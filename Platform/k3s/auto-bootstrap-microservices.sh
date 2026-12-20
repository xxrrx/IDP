#!/usr/bin/env bash
# Host reconciler for Microservice apps (replaces manual OP-24 and OP-21).
# Run by systemd timer `idp-auto-bootstrap.timer` as root.
#
# For every Microservice project in the portal registry created after
# AUTO_BOOTSTRAP_SINCE (so historical/removed apps are never resurrected):
#   0. Seed the placeholder Vault runtime secret of every service (create-only
#      AppRole micro-seeder, see vault/scripts/configure-runtime-secrets.sh
#      setup-micro-seeder) so its ExternalSecret is Ready and Argo is Healthy.
#      Skipped with a warning when the seeder credentials are not installed.
#   1. When its first CI build has replaced every `:bootstrap` image, run the
#      vetted bootstrap-microservice-app.sh (namespace, quota, AppProject,
#      Application). Until then the script's preflight fails and we retry.
#   2. Then run provision-argocd-project-reader.sh so the immutable creator
#      gets read-only Argo CD access to that app.
# Both scripts are idempotent and fail closed on ownership conflicts.
# Usage: auto-bootstrap-microservices.sh [--dry-run]
set -euo pipefail
umask 077

dry_run=0
[[ ${1:-} == --dry-run ]] && dry_run=1
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
platform=$(cd "$here/.." && pwd)
cd "$platform"
conf=${AUTO_BOOTSTRAP_CONF:-/etc/idp/auto-bootstrap.conf}
state_dir=${AUTO_BOOTSTRAP_STATE:-/var/lib/idp/auto-bootstrap}
max_age_days=${AUTO_BOOTSTRAP_MAX_AGE_DAYS:-7}
[[ $max_age_days =~ ^[0-9]{1,3}$ ]] || { echo "invalid AUTO_BOOTSTRAP_MAX_AGE_DAYS" >&2; exit 2; }

exec 9>/run/lock/idp-auto-bootstrap.lock
flock -n 9 || { echo 'another run is in progress'; exit 0; }

[[ -f $conf && ! -L $conf && $(stat -c %u "$conf") == 0 ]] || { echo "missing or unsafe $conf" >&2; exit 2; }
since=$(sed -n 's/^AUTO_BOOTSTRAP_SINCE=\([0-9T:.Z-]*\)$/\1/p' "$conf" | tail -n1)
[[ -n $since ]] || { echo 'AUTO_BOOTSTRAP_SINCE missing' >&2; exit 2; }
install -d -m 0700 "$state_dir"

# Keep the Prometheus target list of Monolithic apps current (best effort).
[[ $dry_run == 1 ]] || "$platform/scripts/sync-mono-targets.sh" || echo 'warning: could not sync Monolithic metric targets' >&2

set -a
# shellcheck disable=SC1091
. "$platform/.env"
set +a
issuer="${FRONTEND_URL%/}/realms/backstage"
gitops_url="git@github.com:${GITHUB_CENTRAL_OWNER}/${GITHUB_SHARED_GITOPS_REPOSITORY}.git"

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
printf %s "$KEYCLOAK_ADMIN_PASSWORD" > "$workdir/kc-admin"
chmod 600 "$workdir/kc-admin"

# Microservice projects only (they carry gitopsPath), newer than the cutoff.
psql_query() {
  docker compose --project-directory "$platform" exec -T postgres \
    psql -X -qAt -U "$POSTGRES_USER" -d backstage -v ON_ERROR_STOP=1 -c "$1"
}
psql_query "copy (select data from \"portal-registry\".portal_projects
  where (data::jsonb ->> 'gitopsPath') is not null
    and (data::jsonb ->> 'createdAt') >= '$since'
    and (data::jsonb ->> 'createdAt') >= to_char((now() - interval '$max_age_days days') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS')
  order by app_name) to stdout" > "$workdir/projects.jsonl"

# Only apps that really have a shared-GitOps path are Microservice apps;
# Monolithic records share the registry but never get apps/<app>.
curl -fsS -H "Authorization: Bearer $GITHUB_SHARED_GITOPS_TOKEN" \
  "https://api.github.com/repos/$GITHUB_CENTRAL_OWNER/$GITHUB_SHARED_GITOPS_REPOSITORY/git/trees/main?recursive=1" \
  | jq -r '.tree[].path' > "$workdir/gitops-paths"

# Seed kv/apps/micro/demo-<app>/<service> with a placeholder when missing.
# Services come from apps/<app>/services/<service>/runtime-secret.yaml in shared GitOps.
seeder_dir=${MICRO_SEEDER_DIR:-$platform/.secrets}
seed_runtime_secrets() {
  local app=$1 service token
  local -a services
  mapfile -t services < <(sed -n "s#^apps/$app/services/\\([a-z][a-z0-9-]*\\)/runtime-secret.yaml\$#\\1#p" "$workdir/gitops-paths")
  [[ ${#services[@]} -gt 0 ]] || return 0
  if [[ ! -s $seeder_dir/micro-seeder.role-id || ! -s $seeder_dir/micro-seeder.secret-id ]]; then
    echo "$app: Vault seeder credentials missing; run vault/scripts/configure-runtime-secrets.sh setup-micro-seeder"
    return 0
  fi
  token=$(jq -n --rawfile r "$seeder_dir/micro-seeder.role-id" --rawfile s "$seeder_dir/micro-seeder.secret-id" \
      '{role_id: ($r | rtrimstr("\n")), secret_id: ($s | rtrimstr("\n"))}' |
    docker compose --project-directory "$platform" exec -T vault vault write -format=json auth/approle/login - |
    jq -er .auth.client_token) || { echo "$app: Vault seeder login failed"; return 0; }
  for service in "${services[@]}"; do
    if VAULT_TOKEN=$token docker compose --project-directory "$platform" exec -T -e VAULT_TOKEN vault \
        vault kv metadata get "kv/apps/micro/demo-$app/$service" >/dev/null 2>&1; then
      continue
    fi
    if VAULT_TOKEN=$token docker compose --project-directory "$platform" exec -T -e VAULT_TOKEN vault \
        vault kv put -cas=0 "kv/apps/micro/demo-$app/$service" PLATFORM_RUNTIME_CONFIG=v1 >/dev/null; then
      echo "$app/$service: seeded Vault runtime secret"
    else
      echo "$app/$service: seeding Vault runtime secret failed"
    fi
  done
}

common_k8s=(KUBECONFIG_PATH=/root/.kube/config KUBE_SERVER=https://127.0.0.1:6443)
metrics=false
[[ -s $platform/.secrets/microservice-metrics-reader-token ]] && metrics=true

while IFS= read -r record; do
  app=$(jq -er --arg issuer "$issuer" \
    'select(.issuer == $issuer and (.state == "access-pending" or .state == "access-ready")) | .appName' \
    <<< "$record" 2>/dev/null) || continue
  [[ $app =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ && ${#app} -le 40 ]] || continue
  [[ $(jq -r .gitopsPath <<< "$record") == "apps/$app" ]] || { echo "$app: unexpected gitopsPath, skipped"; continue; }
  grep -qx "apps/$app/kustomization.yaml" "$workdir/gitops-paths" || continue
  done_marker=$state_dir/$app.done
  [[ -e $done_marker ]] && continue
  [[ $dry_run == 1 ]] || seed_runtime_secrets "$app"

  if ! kubectl -n argocd get application "$app" >/dev/null 2>&1; then
    if [[ $dry_run == 1 ]]; then echo "$app: would bootstrap"; continue; fi
    echo "$app: checking first build and bootstrapping"
    set +e
    env "${common_k8s[@]}" \
      APP_NAME="$app" GITOPS_REPO_URL="$gitops_url" EXPECTED_GITOPS_REPO_URL="$gitops_url" \
      GITOPS_REPO_SLUG="$GITHUB_CENTRAL_OWNER/$GITHUB_SHARED_GITOPS_REPOSITORY" \
      GITOPS_REPO_USERNAME="$GITHUB_CENTRAL_OWNER" GITOPS_REPO_PASSWORD="$GITHUB_SHARED_GITOPS_TOKEN" \
      DOCKERHUB_ACCOUNT="$DOCKERHUB_ACCOUNT" \
      ARGO_REPO_SSH_PRIVATE_KEY_FILE="$platform/.secrets/argocd-gitops-deploy-key" \
      PROVISION_MICROSERVICE_METRICS=$metrics \
      sh "$here/bootstrap-microservice-app.sh" > "$workdir/bootstrap.log" 2>&1
    rc=$?
    set -e
    if [[ $rc != 0 ]]; then
      if grep -q 'image must use\|has no Deployment\|does not exist on main\|curl: (22)' "$workdir/bootstrap.log"; then
        echo "$app: waiting for first image build (rc=$rc)"
      else
        echo "$app: bootstrap failed rc=$rc:"; tail -n 5 "$workdir/bootstrap.log"
      fi
      continue
    fi
    echo "$app: bootstrapped, Argo Synced/Healthy"
  elif [[ $dry_run == 1 ]]; then
    echo "$app: Application exists; would grant creator read access"; continue
  fi

  jq -c . <<< "$record" > "$workdir/$app-project.json"
  chmod 600 "$workdir/$app-project.json"
  if env "${common_k8s[@]}" APP_NAME="$app" PORTAL_PROJECT_RECORD_FILE="$workdir/$app-project.json" \
      KEYCLOAK_BASE_URL=http://127.0.0.1:8081 KEYCLOAK_REALM=backstage KEYCLOAK_ISSUER="$issuer" \
      KEYCLOAK_ADMIN_REALM=master KEYCLOAK_ADMIN_CLIENT_ID=admin-cli \
      KEYCLOAK_ADMIN_USERNAME="$KEYCLOAK_ADMIN_USER" KEYCLOAK_ADMIN_PASSWORD_FILE="$workdir/kc-admin" \
      sh "$here/provision-argocd-project-reader.sh"; then
    date -u +%Y-%m-%dT%H:%M:%SZ > "$done_marker"
    echo "$app: creator read-only Argo access granted"
  else
    echo "$app: reader provisioning failed; will retry"
  fi
done < "$workdir/projects.jsonl"
