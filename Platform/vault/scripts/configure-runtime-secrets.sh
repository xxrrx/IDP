#!/usr/bin/env bash
# Configure Vault for application runtime variables. Run from any directory on
# the platform host with an operator token in the environment (never as an
# argument):
#
#   read -rs VAULT_TOKEN && export VAULT_TOKEN
#   vault/scripts/configure-runtime-secrets.sh setup
#   vault/scripts/configure-runtime-secrets.sh rotate-mono-secret-id
#   vault/scripts/configure-runtime-secrets.sh setup-backstage
#   vault/scripts/configure-runtime-secrets.sh seed-micro <app> <service>...
#   vault/scripts/configure-runtime-secrets.sh setup-micro-seeder
#
# The script is idempotent. It prints mount accessors and role names only;
# tokens, secret IDs and secret values never reach stdout or command lines.
set -euo pipefail

platform_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$platform_dir"

: "${VAULT_TOKEN:?export an operator VAULT_TOKEN first (read -rs VAULT_TOKEN)}"
export VAULT_TOKEN

MONO_CRED_DIR=${MONO_CRED_DIR:-/opt/idp/vault}
MONO_DEPLOY_GROUP=${MONO_DEPLOY_GROUP:-mono-deploy}
K8S_CA_FILE=${K8S_CA_FILE:-.secrets/microservice-k3s-server-ca.crt}
K8S_REVIEWER_TOKEN_FILE=${K8S_REVIEWER_TOKEN_FILE:-.secrets/vault-token-reviewer-token}
K8S_HOST=${K8S_HOST:-https://k3s:6443}
MICRO_NAMESPACE_GLOB=${MICRO_NAMESPACE_GLOB:-demo-*}

# VAULT_CONTAINER targets another container (e.g. a disposable test Vault).
VAULT_CONTAINER=${VAULT_CONTAINER:-}
v() {
  if [[ -n $VAULT_CONTAINER ]]; then
    docker exec -i -e VAULT_TOKEN -e VAULT_ADDR=http://127.0.0.1:8200 "$VAULT_CONTAINER" vault "$@"
  else
    docker compose exec -T -e VAULT_TOKEN vault vault "$@"
  fi
}
vault_container_id() {
  if [[ -n $VAULT_CONTAINER ]]; then printf '%s' "$VAULT_CONTAINER"; else docker compose ps -q vault; fi
}

name_ok() { [[ $1 =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ && ${#1} -le 40 ]]; }

ensure_kv() {
  if v secrets list -format=json | jq -e 'has("kv/")' >/dev/null; then
    v secrets list -format=json | jq -e '."kv/".options.version == "2"' >/dev/null ||
      { echo 'Mount kv/ exists but is not KV version 2' >&2; exit 3; }
  else
    v secrets enable -path=kv -version=2 kv >/dev/null
  fi
  echo 'KV v2 mount: kv/'
}

ensure_auth() {
  local path=$1 type=$2
  if ! v auth list -format=json | jq -e --arg p "$path/" 'has($p)' >/dev/null; then
    v auth enable -path="$path" "$type" >/dev/null
  fi
  v auth list -format=json | jq -r --arg p "$path/" '.[$p].accessor'
}

host_cidrs() {
  # Requests from the host reach Vault through Docker's userland proxy, so the
  # container sees the platform network gateway as the source address.
  local gateway
  gateway=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' \
    "$(vault_container_id)")
  [[ $gateway =~ ^[0-9.]+$ ]] || { echo 'Cannot determine platform gateway' >&2; exit 3; }
  printf '127.0.0.1/32,%s/32' "$gateway"
}

write_mono_secret_id() {
  local tmp accessor_file="$MONO_CRED_DIR/mono-runtime.secret-id-accessor" old_accessor=
  install -d -o root -g "$MONO_DEPLOY_GROUP" -m 0750 "$MONO_CRED_DIR"
  [[ -f $accessor_file ]] && old_accessor=$(<"$accessor_file")
  tmp=$(mktemp "$MONO_CRED_DIR/.secret-id.XXXXXX")
  if ! v write -f -format=json auth/approle/role/mono-runtime/secret-id > "$tmp"; then
    rm -f "$tmp"; echo 'Could not create mono secret ID' >&2; exit 3
  fi
  jq -r '.data.secret_id_accessor' "$tmp" > "$accessor_file.new"
  jq -r '.data.secret_id' "$tmp" > "$MONO_CRED_DIR/mono-runtime.secret-id.new"
  rm -f "$tmp"
  chown root:root "$accessor_file.new" && chmod 0600 "$accessor_file.new"
  chown root:"$MONO_DEPLOY_GROUP" "$MONO_CRED_DIR/mono-runtime.secret-id.new"
  chmod 0640 "$MONO_CRED_DIR/mono-runtime.secret-id.new"
  mv "$MONO_CRED_DIR/mono-runtime.secret-id.new" "$MONO_CRED_DIR/mono-runtime.secret-id"
  mv "$accessor_file.new" "$accessor_file"
  if [[ -n $old_accessor ]]; then
    printf '{"secret_id_accessor":"%s"}' "$old_accessor" |
      v write auth/approle/role/mono-runtime/secret-id-accessor/destroy - >/dev/null || true
  fi
  echo "Mono secret ID written to $MONO_CRED_DIR${old_accessor:+ (previous one destroyed)}"
}

setup_mono() {
  local cidrs
  ensure_auth approle approle >/dev/null
  v policy write runtime-mono-read - < vault/policies/runtime-mono-read.hcl >/dev/null
  cidrs=$(host_cidrs)
  v write auth/approle/role/mono-runtime \
    token_policies=runtime-mono-read token_ttl=60s token_max_ttl=120s \
    token_num_uses=0 secret_id_ttl=0 \
    token_bound_cidrs="$cidrs" secret_id_bound_cidrs="$cidrs" >/dev/null
  install -d -o root -g "$MONO_DEPLOY_GROUP" -m 0750 "$MONO_CRED_DIR"
  v read -format=json auth/approle/role/mono-runtime/role-id |
    jq -r '.data.role_id' > "$MONO_CRED_DIR/mono-runtime.role-id"
  chown root:"$MONO_DEPLOY_GROUP" "$MONO_CRED_DIR/mono-runtime.role-id"
  chmod 0640 "$MONO_CRED_DIR/mono-runtime.role-id"
  [[ -s $MONO_CRED_DIR/mono-runtime.secret-id ]] || write_mono_secret_id
  echo "AppRole mono-runtime ready (bound to $cidrs)"
}

setup_micro() {
  local accessor
  [[ -s $K8S_CA_FILE ]] || { echo "Missing $K8S_CA_FILE" >&2; exit 2; }
  [[ -s $K8S_REVIEWER_TOKEN_FILE ]] ||
    { echo "Missing $K8S_REVIEWER_TOKEN_FILE; run k3s/provision-vault-token-reviewer.sh" >&2; exit 2; }
  accessor=$(ensure_auth kubernetes kubernetes)
  jq -n --arg host "$K8S_HOST" --rawfile ca "$K8S_CA_FILE" --rawfile jwt "$K8S_REVIEWER_TOKEN_FILE" \
    '{kubernetes_host: $host, kubernetes_ca_cert: $ca, token_reviewer_jwt: ($jwt | rtrimstr("\n")), disable_local_ca_jwt: true}' |
    v write auth/kubernetes/config - >/dev/null
  sed "s/__K8S_ACCESSOR__/$accessor/" vault/policies/runtime-micro-read.hcl.tmpl |
    v policy write runtime-micro-read - >/dev/null
  jq -n --arg ns "$MICRO_NAMESPACE_GLOB" '{
      bound_service_account_names: ["runtime-secrets-reader"],
      bound_service_account_namespaces: [$ns],
      alias_name_source: "serviceaccount_name",
      token_policies: ["runtime-micro-read"],
      audience: "vault",
      token_ttl: "10m", token_max_ttl: "30m"
    }' |
    v write auth/kubernetes/role/micro-runtime - >/dev/null
  echo "Kubernetes auth ready: accessor=$accessor role=micro-runtime namespaces=$MICRO_NAMESPACE_GLOB"
}

setup_backstage() {
  local ip=${BACKSTAGE_PLATFORM_IP:-172.31.0.210} dir=.secrets tmp
  [[ $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo 'BACKSTAGE_PLATFORM_IP is invalid' >&2; exit 2; }
  ensure_auth approle approle >/dev/null
  v policy write runtime-backstage - < vault/policies/runtime-backstage.hcl >/dev/null
  v write auth/approle/role/backstage-runtime \
    token_policies=runtime-backstage token_ttl=15m token_max_ttl=30m \
    secret_id_ttl=0 token_bound_cidrs="$ip/32" secret_id_bound_cidrs="$ip/32" >/dev/null
  install -d -m 0700 "$dir"
  umask 077
  v read -format=json auth/approle/role/backstage-runtime/role-id |
    jq -r '.data.role_id' > "$dir/backstage-vault-role-id.new"
  if [[ ! -s $dir/backstage-vault-secret-id ]]; then
    tmp=$(mktemp "$dir/.bs-secret.XXXXXX")
    v write -f -format=json auth/approle/role/backstage-runtime/secret-id > "$tmp" ||
      { rm -f "$tmp"; echo 'Could not create Backstage secret ID' >&2; exit 3; }
    jq -r '.data.secret_id' "$tmp" > "$dir/backstage-vault-secret-id.new"
    rm -f "$tmp"
    chown 1000:1000 "$dir/backstage-vault-secret-id.new"; chmod 0400 "$dir/backstage-vault-secret-id.new"
    mv "$dir/backstage-vault-secret-id.new" "$dir/backstage-vault-secret-id"
  fi
  chown 1000:1000 "$dir/backstage-vault-role-id.new"; chmod 0400 "$dir/backstage-vault-role-id.new"
  mv "$dir/backstage-vault-role-id.new" "$dir/backstage-vault-role-id"
  echo "AppRole backstage-runtime ready (bound to $ip/32); credentials in $dir/backstage-vault-*"
}

setup_micro_seeder() {
  # Create-only AppRole used by k3s/auto-bootstrap-microservices.sh (root on
  # this host) to seed the placeholder secret of each new Microservice app.
  local cidrs dir=${MICRO_SEEDER_DIR:-.secrets} tmp
  ensure_auth approle approle >/dev/null
  v policy write runtime-micro-seed - < vault/policies/runtime-micro-seed.hcl >/dev/null
  cidrs=$(host_cidrs)
  v write auth/approle/role/micro-seeder \
    token_policies=runtime-micro-seed token_ttl=2m token_max_ttl=5m \
    secret_id_ttl=0 token_bound_cidrs="$cidrs" secret_id_bound_cidrs="$cidrs" >/dev/null
  install -d -m 0700 "$dir"
  umask 077
  v read -format=json auth/approle/role/micro-seeder/role-id |
    jq -r '.data.role_id' > "$dir/micro-seeder.role-id"
  if [[ ! -s $dir/micro-seeder.secret-id ]]; then
    tmp=$(mktemp "$dir/.seeder-secret.XXXXXX")
    v write -f -format=json auth/approle/role/micro-seeder/secret-id > "$tmp" ||
      { rm -f "$tmp"; echo 'Could not create seeder secret ID' >&2; exit 3; }
    jq -r '.data.secret_id' "$tmp" > "$dir/micro-seeder.secret-id"
    rm -f "$tmp"
  fi
  chmod 0600 "$dir/micro-seeder.role-id" "$dir/micro-seeder.secret-id"
  echo "AppRole micro-seeder ready (create-only, bound to $cidrs); credentials in $dir/micro-seeder.*"
}

seed_micro() {
  local app=${1:-} namespace path
  shift || true
  name_ok "$app" || { echo 'usage: seed-micro <app> <service>...' >&2; exit 2; }
  [[ $# -gt 0 ]] || { echo 'At least one service is required' >&2; exit 2; }
  namespace="demo-$app"
  for service in "$@"; do
    name_ok "$service" || { echo "Invalid service name: $service" >&2; exit 2; }
    path="kv/apps/micro/$namespace/$service"
    if v kv metadata get "$path" >/dev/null 2>&1; then
      echo "Exists: $path"
    else
      v kv put -cas=0 "$path" PLATFORM_RUNTIME_CONFIG=v1 >/dev/null
      echo "Seeded: $path"
    fi
  done
}

case ${1:-} in
  setup)
    [[ $(id -u) == 0 ]] || { echo 'setup writes root-owned credentials; run as root' >&2; exit 2; }
    ensure_kv
    setup_mono
    setup_micro
    ;;
  setup-mono)
    [[ $(id -u) == 0 ]] || { echo 'run as root' >&2; exit 2; }
    ensure_kv
    setup_mono
    ;;
  setup-micro)
    ensure_kv
    setup_micro
    ;;
  setup-backstage)
    [[ $(id -u) == 0 ]] || { echo 'run as root' >&2; exit 2; }
    ensure_kv
    setup_backstage
    ;;
  rotate-mono-secret-id)
    [[ $(id -u) == 0 ]] || { echo 'run as root' >&2; exit 2; }
    write_mono_secret_id
    ;;
  setup-micro-seeder)
    [[ $(id -u) == 0 ]] || { echo 'run as root' >&2; exit 2; }
    ensure_kv
    setup_micro_seeder
    ;;
  seed-micro)
    shift
    seed_micro "$@"
    ;;
  *)
    sed -n '2,13p' "$0" >&2
    exit 2
    ;;
esac
