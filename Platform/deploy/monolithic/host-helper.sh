#!/usr/bin/env bash
# Install at a platform-owned path and bind an SSH key to this command.
set -euo pipefail

if [[ ${1:-} == --ssh ]]; then
  local_test=0
  read -r -a request <<< "${SSH_ORIGINAL_COMMAND:-}"
  if [[ ${#request[@]} -eq 2 && ${request[0]} == status ]]; then
    operation=status
    service=${request[1]}
  elif [[ ${#request[@]} -eq 4 && ${request[0]} == deploy ]]; then
    operation=deploy
    service=${request[1]}
    digest=${request[2]}
    source_sha=${request[3]}
  else
    echo 'Invalid deployment request' >&2; exit 2
  fi
elif [[ ${1:-} == --ssh-control ]]; then
  # Platform control key held only by Backstage: read status or request an
  # allocation. It can never deploy; generated repositories never receive it.
  local_test=0
  read -r -a request <<< "${SSH_ORIGINAL_COMMAND:-}"
  if [[ ${#request[@]} -eq 2 && ${request[0]} =~ ^(status|allocate)$ ]]; then
    operation=${request[0]}
    service=${request[1]}
  else
    echo 'Invalid control request' >&2; exit 2
  fi
else
  [[ ${MONO_LOCAL_TEST:-0} == 1 ]] || { echo 'Direct invocation disabled' >&2; exit 2; }
  local_test=1
  if [[ ${1:-} =~ ^(status|allocate)$ && $# -eq 2 ]]; then
    operation=$1
    service=$2
  else
    operation=deploy
    service=${1:?service required}
    digest=${2:?image digest required}
    source_sha=${3:?source SHA required}
  fi
fi

[[ $service =~ ^[a-z][a-z0-9-]{1,39}$ ]] || { echo 'Invalid service' >&2; exit 2; }
if [[ $operation == allocate ]]; then
  if [[ $local_test == 1 ]]; then
    exec bash "${MONO_TEST_ALLOCATOR:?test allocator required}" "$service"
  fi
  exec sudo -n /opt/idp/bin/mono-allocate "$service"
fi
if [[ $operation == deploy ]]; then
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ && $source_sha =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid release ID' >&2; exit 2; }
fi
config_root=/opt/idp/apps
if [[ $local_test == 1 ]]; then
  config_root=${MONO_TEST_CONFIG_ROOT:?test config root required}
fi
config_dir="$config_root/$service"
config="$config_dir/deploy.conf"
[[ ! -L $config_root && $(stat -c %u "$config_root") == 0 ]] || { echo 'Configuration root invalid' >&2; exit 1; }
(( (8#$(stat -c %a "$config_root") & 8#022) == 0 )) || { echo 'Configuration root writable' >&2; exit 1; }
if [[ $operation == status && ! -e $config && ! -L $config ]]; then
  printf '{"state":"unallocated","observedAt":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  exit 0
fi
[[ ! -L $config_dir && ! -L $config && -f $config ]] || { echo 'Approved service configuration unavailable' >&2; exit 1; }
[[ $(stat -c %u "$config_dir") == 0 && $(stat -c %u "$config") == 0 ]] || { echo 'Service configuration owner invalid' >&2; exit 1; }
(( (8#$(stat -c %a "$config_dir") & 8#022) == 0 )) || { echo 'Service configuration directory writable' >&2; exit 1; }
(( (8#$(stat -c %a "$config") & 8#022) == 0 )) || { echo 'Service configuration writable' >&2; exit 1; }
# This file is platform-owned. The SSH identity cannot edit it.
source "$config"
: "${MONO_IMAGE_REPO:?approved image repo missing}"
: "${MONO_HOST_PORT:?approved host port missing}"
: "${MONO_DOCKER_NETWORK:?approved network missing}"
container="mono-$service"
host_port=$MONO_HOST_PORT
network=$MONO_DOCKER_NETWORK
volume=${MONO_VOLUME_NAME:-none}

if [[ $operation == deploy ]]; then
  image="$MONO_IMAGE_REPO:$source_sha"
  [[ $image =~ ^docker\.io/[a-z0-9][a-z0-9_-]*/[a-z][a-z0-9-]*:[0-9a-f]{40}$ ]] || { echo 'Invalid approved image reference' >&2; exit 2; }
  [[ $source_sha =~ ^[0-9a-f]{40}$ && $image == *":$source_sha" ]] || { echo 'Image/source SHA mismatch' >&2; exit 2; }
else
  [[ $MONO_IMAGE_REPO =~ ^docker\.io/[a-z0-9][a-z0-9_-]*/[a-z][a-z0-9-]*$ ]] || { echo 'Invalid approved image repository' >&2; exit 2; }
fi
[[ $container =~ ^mono-[a-z][a-z0-9-]*$ ]] || { echo 'Invalid container name' >&2; exit 2; }
[[ $host_port =~ ^[0-9]+$ ]] && ((10#$host_port >= 1 && 10#$host_port <= 65535)) || { echo 'Invalid host port' >&2; exit 2; }
[[ $network =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || { echo 'Invalid Docker network' >&2; exit 2; }
[[ $volume == none || $volume =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || { echo 'Invalid Docker volume' >&2; exit 2; }

# Runtime variables (opt-in per allocation): MONO_RUNTIME_SECRETS=vault reads
# kv/apps/mono/<service> with the host's mono-runtime AppRole before anything
# is changed. Any Vault failure keeps the existing container (fail closed).
runtime_mode=${MONO_RUNTIME_SECRETS:-none}
[[ $runtime_mode == none || $runtime_mode == vault ]] || { echo 'Invalid runtime secrets mode' >&2; exit 2; }
runtime_env_file=''
runtime_env_sha=none
work_dir=''
cleanup() { [[ -n $work_dir ]] && rm -rf "$work_dir"; return 0; }
trap cleanup EXIT

load_runtime_env() {
  local addr=${MONO_VAULT_ADDR:-http://127.0.0.1:8200} cred_dir=/opt/idp/vault
  local role_id secret_id code token
  [[ $local_test == 1 ]] && cred_dir=${MONO_TEST_VAULT_CRED_DIR:?test Vault credential dir required}
  [[ $addr =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo 'Invalid Vault address' >&2; exit 2; }
  for file in "$cred_dir/mono-runtime.role-id" "$cred_dir/mono-runtime.secret-id"; do
    [[ ! -L $file && -f $file && $(stat -c %u "$file") == 0 ]] || { echo 'Runtime secret credentials unavailable' >&2; exit 1; }
    (( (8#$(stat -c %a "$file") & 8#022) == 0 )) || { echo 'Runtime secret credentials writable' >&2; exit 1; }
  done
  role_id=$(<"$cred_dir/mono-runtime.role-id")
  secret_id=$(<"$cred_dir/mono-runtime.secret-id")
  [[ $role_id =~ ^[A-Za-z0-9-]{8,128}$ && $secret_id =~ ^[A-Za-z0-9-]{8,128}$ ]] || { echo 'Runtime secret credentials invalid' >&2; exit 1; }

  work_dir=$(mktemp -d)
  # Credentials and tokens travel in files/stdin, never in process arguments.
  code=$(jq -n --arg r "$role_id" --arg s "$secret_id" '{role_id: $r, secret_id: $s}' |
    curl --silent --max-time 10 -X POST --data @- -o "$work_dir/login" -w '%{http_code}' \
      "$addr/v1/auth/approle/login" 2>/dev/null) || code=000
  [[ $code == 200 ]] || { echo "Runtime secrets unavailable (Vault login HTTP $code); existing container retained" >&2; exit 1; }
  token=$(jq -r '.auth.client_token // empty' "$work_dir/login")
  rm -f "$work_dir/login"
  [[ -n $token ]] || { echo 'Runtime secrets unavailable (no Vault token); existing container retained' >&2; exit 1; }
  printf 'X-Vault-Token: %s\n' "$token" > "$work_dir/header"
  unset token secret_id

  code=$(curl --silent --max-time 10 -H @"$work_dir/header" -o "$work_dir/kv" -w '%{http_code}' \
    "$addr/v1/kv/data/apps/mono/$service" 2>/dev/null) || code=000
  curl --silent --max-time 5 -X POST -H @"$work_dir/header" -o /dev/null \
    "$addr/v1/auth/token/revoke-self" 2>/dev/null || true
  rm -f "$work_dir/header"
  case $code in
    200) ;;
    404) rm -f "$work_dir/kv"; return 0 ;;
    *) echo "Runtime secrets unavailable (Vault read HTTP $code); existing container retained" >&2; exit 1 ;;
  esac

  # Validate before Docker sees anything: names, reserved names, single-line
  # string values, at most 64 variables. Errors name the key, never the value.
  if ! jq -r '
      def reserved: ["PORT","METRICS_PORT","APP_VERSION","APP_NAME","SERVICE_NAME","APP_ENVIRONMENT"];
      .data.data
      | if type != "object" then error("runtime variables are not an object") else . end
      | if length > 64 then error("more than 64 runtime variables") else . end
      | to_entries[]
      | if (.key | test("^[A-Z][A-Z0-9_]{0,63}$") | not) then error("invalid variable name: \(.key | tostring | .[0:64])")
        elif (.key as $k | reserved | index($k)) then error("reserved variable name: \(.key)")
        elif (.value | type) != "string" then error("value of \(.key) is not a string")
        elif (.value | test("[\n\r\u0000]")) then error("value of \(.key) contains a line break or NUL")
        else "\(.key)=\(.value)" end' "$work_dir/kv" > "$work_dir/env" 2> "$work_dir/err"; then
    echo "Invalid runtime variables: $(sed -En 's/^jq: error( \([^)]*\))?: //p' "$work_dir/err" | head -1)" >&2
    exit 2
  fi
  rm -f "$work_dir/kv" "$work_dir/err"
  if [[ -s $work_dir/env ]]; then
    runtime_env_file=$work_dir/env
    runtime_env_sha=$(sha256sum "$runtime_env_file" | cut -c1-64)
  fi
}

if [[ $operation == deploy && $runtime_mode == vault ]]; then
  load_runtime_env
fi

# A failed inspect cannot distinguish a missing container from an unreachable
# daemon. A successful exact-name inventory is required before reporting absence
# or proceeding with a first deployment.
container_id=$(docker container ls --all --filter "name=^/${container}$" --format '{{.ID}}' 2>/dev/null) || {
  echo 'Docker host unavailable' >&2; exit 1;
}

if [[ $operation == status ]]; then
  observed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if [[ -z $container_id ]]; then
    printf '{"state":"absent","imageRepository":"%s","observedAt":"%s"}\n' "$MONO_IMAGE_REPO" "$observed_at"
    exit 0
  fi
  read -r container_state image_id running_sha managed started_at <<< "$(docker inspect -f '{{.State.Status}} {{.Image}} {{index .Config.Labels "mono.source-sha"}} {{index .Config.Labels "mono.managed"}} {{.State.StartedAt}}' "$container")"
  [[ $managed == true && $container_state =~ ^(running|created|restarting|exited|dead|paused)$ && $image_id =~ ^sha256:[0-9a-f]{64}$ && $running_sha =~ ^[0-9a-f]{40}$ && $started_at =~ ^[0-9TZ:.-]+$ ]] || { echo 'Container status invalid' >&2; exit 1; }
  repo_digests=$(docker image inspect -f '{{json .RepoDigests}}' "$image_id" 2>/dev/null || true)
  approved_repo=${MONO_IMAGE_REPO#docker.io/}
  running_digest=''
  if [[ $repo_digests =~ ${approved_repo}@sha256:([0-9a-f]{64}) ]]; then
    running_digest="sha256:${BASH_REMATCH[1]}"
  elif [[ $repo_digests =~ ${MONO_IMAGE_REPO}@sha256:([0-9a-f]{64}) ]]; then
    running_digest="sha256:${BASH_REMATCH[1]}"
  fi
  health=unhealthy
  if [[ $container_state == running ]]; then
    response=$(curl --fail --silent --max-time 2 "http://127.0.0.1:${host_port}/health" 2>/dev/null || true)
    version=$(curl --fail --silent --max-time 2 "http://127.0.0.1:${host_port}/version" 2>/dev/null || true)
    response_compact=${response//[[:space:]]/}
    version_compact=${version//[[:space:]]/}
    if [[ $response_compact == *'"status":"ok"'* && $version_compact == *"\"version\":\"${running_sha}\""* ]]; then health=healthy; fi
  fi
  printf '{"state":"%s","health":"%s","sourceSha":"%s","imageId":"%s","imageDigest":"%s","imageRepository":"%s","startedAt":"%s","observedAt":"%s"}\n' \
    "$container_state" "$health" "$running_sha" "$image_id" "$running_digest" "$MONO_IMAGE_REPO" "$started_at" "$observed_at"
  exit 0
fi

docker network inspect "$network" >/dev/null 2>&1 || { echo 'Docker network unavailable' >&2; exit 1; }
old_id=''
old_sha=''
old_env_sha=none
if [[ -n $container_id ]]; then
  managed=$(docker inspect -f '{{index .Config.Labels "mono.managed"}}' "$container")
  [[ $managed == true ]] || { echo 'Refusing to replace unmanaged container' >&2; exit 1; }
  old_id=$(docker inspect -f '{{.Image}}' "$container")
  old_sha=$(docker inspect -f '{{index .Config.Labels "mono.source-sha"}}' "$container")
  old_env_sha=$(docker inspect -f '{{index .Config.Labels "mono.runtime-env-sha"}}' "$container")
  [[ -n $old_env_sha && $old_env_sha != '<no value>' ]] || old_env_sha=none
  [[ $old_id =~ ^sha256:[0-9a-f]{64}$ && $old_sha =~ ^[0-9a-f]{40}$ ]] || { echo 'Existing container lacks rollback metadata' >&2; exit 1; }
fi

selected_image=$image

run_container() {
  local selected_image=$1 selected_sha=$2
  local -a args=(run -d --restart unless-stopped --name "$container"
    --label mono.managed=true --label "mono.source-sha=$selected_sha"
    --label "mono.runtime-env-sha=$runtime_env_sha"
    --network "$network" -p "127.0.0.1:${host_port}:8080"
    --user 1000:1000 --memory 256m --cpus 1 --pids-limit 100 --cap-drop ALL
    --security-opt no-new-privileges --read-only
    --tmpfs /tmp:rw,nosuid,nodev,size=16m)
  if [[ $volume != none ]]; then args+=(-v "${volume}:/app/data"); fi
  # Rollback also uses the current runtime variables.
  if [[ -n $runtime_env_file ]]; then args+=(--env-file "$runtime_env_file"); fi
  docker "${args[@]}" "$selected_image" >/dev/null
}

healthy() {
  local expected_sha=$1 result version result_compact version_compact
  for _ in {1..12}; do
    result=$(curl --fail --silent --max-time 2 "http://127.0.0.1:${host_port}/health" 2>/dev/null || true)
    version=$(curl --fail --silent --max-time 2 "http://127.0.0.1:${host_port}/version" 2>/dev/null || true)
    result_compact=${result//[[:space:]]/}
    version_compact=${version//[[:space:]]/}
    if [[ $result_compact == *'"status":"ok"'* && $version_compact == *"\"version\":\"${expected_sha}\""* ]]; then return 0; fi
    sleep 2
  done
  return 1
}

if [[ -n $old_id ]]; then
  healthy "$old_sha" || { echo 'Existing release is not healthy; refusing replacement' >&2; exit 1; }
  old_digests=$(docker image inspect -f '{{json .RepoDigests}}' "$old_id" 2>/dev/null || true)
  approved_repo=${MONO_IMAGE_REPO#docker.io/}
  if [[ $old_sha == "$source_sha" && $old_env_sha == "$runtime_env_sha" && ( $old_digests == *"${approved_repo}@${digest}"* || $old_digests == *"${MONO_IMAGE_REPO}@${digest}"* ) ]]; then
    echo "Already healthy: source_sha=$source_sha digest=$digest container=$container"
    exit 0
  fi
fi
if [[ $local_test != 1 ]]; then
  selected_image="${image%:*}@${digest}"
  docker pull "$selected_image" >/dev/null || { echo 'Image pull failed; existing container retained' >&2; exit 1; }
fi
if [[ -n $old_id ]]; then
  docker rm -f "$container" >/dev/null || { echo 'Could not remove old container; deployment aborted' >&2; exit 1; }
fi

if run_container "$selected_image" "$source_sha" && healthy "$source_sha"; then
  echo "Deploy healthy: source_sha=$source_sha container=$container"
  exit 0
fi

echo 'New version failed start or health; restoring previous image' >&2
docker rm -f "$container" >/dev/null 2>&1 || true
if [[ -z $old_id ]]; then
  echo 'No previous image exists; deployment failed' >&2
  exit 1
fi
if run_container "$old_id" "$old_sha" && healthy "$old_sha"; then
  echo "Rollback healthy: source_sha=$old_sha container=$container" >&2
else
  echo 'Rollback failed; operator intervention required' >&2
fi
exit 1
