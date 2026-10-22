#!/usr/bin/env bash
# Install at a platform-owned path and bind an SSH key to this command.
set -euo pipefail

if [[ ${1:-} == --ssh ]]; then
  local_test=0
  read -r -a request <<< "${SSH_ORIGINAL_COMMAND:-}"
  [[ ${#request[@]} -eq 4 && ${request[0]} == deploy ]] || { echo 'Invalid deployment request' >&2; exit 2; }
  service=${request[1]}
  digest=${request[2]}
  source_sha=${request[3]}
else
  [[ ${MONO_LOCAL_TEST:-0} == 1 ]] || { echo 'Direct invocation disabled' >&2; exit 2; }
  local_test=1
  service=${1:?service required}
  digest=${2:?image digest required}
  source_sha=${3:?source SHA required}
fi

[[ $service =~ ^[a-z][a-z0-9-]{1,39}$ ]] || { echo 'Invalid service' >&2; exit 2; }
[[ $digest =~ ^sha256:[0-9a-f]{64}$ && $source_sha =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid release ID' >&2; exit 2; }
config_root=/opt/idp/apps
if [[ $local_test == 1 ]]; then
  config_root=${MONO_TEST_CONFIG_ROOT:?test config root required}
fi
config_dir="$config_root/$service"
config="$config_dir/deploy.conf"
[[ ! -L $config_root && $(stat -c %u "$config_root") == 0 ]] || { echo 'Configuration root invalid' >&2; exit 1; }
(( (8#$(stat -c %a "$config_root") & 8#022) == 0 )) || { echo 'Configuration root writable' >&2; exit 1; }
[[ ! -L $config_dir && ! -L $config && -f $config ]] || { echo 'Approved service configuration unavailable' >&2; exit 1; }
[[ $(stat -c %u "$config_dir") == 0 && $(stat -c %u "$config") == 0 ]] || { echo 'Service configuration owner invalid' >&2; exit 1; }
(( (8#$(stat -c %a "$config_dir") & 8#022) == 0 )) || { echo 'Service configuration directory writable' >&2; exit 1; }
(( (8#$(stat -c %a "$config") & 8#022) == 0 )) || { echo 'Service configuration writable' >&2; exit 1; }
# This file is platform-owned. The SSH identity cannot edit it.
source "$config"
: "${MONO_IMAGE_REPO:?approved image repo missing}"
: "${MONO_HOST_PORT:?approved host port missing}"
: "${MONO_DOCKER_NETWORK:?approved network missing}"
image="$MONO_IMAGE_REPO:$source_sha"
container="mono-$service"
host_port=$MONO_HOST_PORT
network=$MONO_DOCKER_NETWORK
volume=${MONO_VOLUME_NAME:-none}

[[ $image =~ ^docker\.io/[a-z0-9][a-z0-9_-]*/[a-z][a-z0-9-]*:[0-9a-f]{40}$ ]] || { echo 'Invalid approved image reference' >&2; exit 2; }
[[ $source_sha =~ ^[0-9a-f]{40}$ && $image == *":$source_sha" ]] || { echo 'Image/source SHA mismatch' >&2; exit 2; }
[[ $container =~ ^mono-[a-z][a-z0-9-]*$ ]] || { echo 'Invalid container name' >&2; exit 2; }
[[ $host_port =~ ^[0-9]+$ ]] && ((10#$host_port >= 1 && 10#$host_port <= 65535)) || { echo 'Invalid host port' >&2; exit 2; }
[[ $network =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || { echo 'Invalid Docker network' >&2; exit 2; }
[[ $volume == none || $volume =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || { echo 'Invalid Docker volume' >&2; exit 2; }

docker network inspect "$network" >/dev/null 2>&1 || { echo 'Docker network unavailable' >&2; exit 1; }
old_id=''
old_sha=''
if docker container inspect "$container" >/dev/null 2>&1; then
  managed=$(docker inspect -f '{{index .Config.Labels "mono.managed"}}' "$container")
  [[ $managed == true ]] || { echo 'Refusing to replace unmanaged container' >&2; exit 1; }
  old_id=$(docker inspect -f '{{.Image}}' "$container")
  old_sha=$(docker inspect -f '{{index .Config.Labels "mono.source-sha"}}' "$container")
  [[ $old_id =~ ^sha256:[0-9a-f]{64}$ && $old_sha =~ ^[0-9a-f]{40}$ ]] || { echo 'Existing container lacks rollback metadata' >&2; exit 1; }
fi

selected_image=$image

run_container() {
  local selected_image=$1 selected_sha=$2
  local -a args=(run -d --restart unless-stopped --name "$container"
    --label mono.managed=true --label "mono.source-sha=$selected_sha"
    --network "$network" -p "127.0.0.1:${host_port}:8080"
    --user 1000:1000 --memory 256m --cpus 1 --pids-limit 100 --cap-drop ALL
    --security-opt no-new-privileges --read-only
    --tmpfs /tmp:rw,nosuid,nodev,size=16m)
  if [[ $volume != none ]]; then args+=(-v "${volume}:/app/data"); fi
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
  if [[ $old_sha == "$source_sha" ]]; then
    echo "Already healthy: source_sha=$source_sha container=$container"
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
