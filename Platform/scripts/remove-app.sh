#!/usr/bin/env bash
# Remove one portal application (OP-29) from every system it was provisioned in.
#   scripts/remove-app.sh <app>                 # plan only (default)
#   scripts/remove-app.sh <app> --yes [--release-name] [--delete-images]
#
# Microservice: Argo Application/AppProject, namespace demo-<app>, apps/<app> in
#   the shared GitOps repo, Keycloak group project-<app>-readers, metrics targets.
# Monolithic: container mono-<app>, its image, /opt/idp/apps/<app>.
# Both: archive the GitHub repo (history kept), optionally delete Docker Hub
#   images, optionally release the name in the portal registry (audit kept).
# Catalog: an admin then uses "Unregister entity" on the component page.
# Runs as root on the platform host. Never touches shared credentials or volumes.
set -euo pipefail
umask 077

app=${1:-}
shift || true
apply=0 release=0 images=0
for arg in "$@"; do
  case $arg in
    --yes) apply=1 ;;
    --release-name) release=1 ;;
    --delete-images) images=1 ;;
    *) echo "unknown option $arg" >&2; exit 2 ;;
  esac
done
[[ $app =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ && ${#app} -le 40 ]] || { echo 'usage: remove-app.sh <app> [--yes] [--release-name] [--delete-images]' >&2; exit 2; }
[[ $(id -u) == 0 ]] || { echo 'Run as root' >&2; exit 2; }

platform=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$platform"
set -a
# shellcheck disable=SC1091
. ./.env
set +a
owner=$GITHUB_CENTRAL_OWNER
gitops_repo=$GITHUB_SHARED_GITOPS_REPOSITORY
gh() { curl -fsS -H "Authorization: Bearer $GITHUB_TOKEN" -H 'Accept: application/vnd.github+json' "$@"; }
psql_q() { docker compose exec -T postgres psql -X -qAt -U "$POSTGRES_USER" -d backstage -v ON_ERROR_STOP=1 -c "$1"; }
step() { if [[ $apply == 1 ]]; then echo "→ $*"; else echo "[plan] $*"; fi; }

# Hold the auto-bootstrap lock so the timer cannot re-create the app meanwhile.
exec 9>/run/lock/idp-auto-bootstrap.lock
flock -w 600 9 || { echo 'auto-bootstrap is busy; retry later' >&2; exit 1; }

record=$(psql_q "select data from \"portal-registry\".portal_projects where app_name = '$app'" || true)
services=$(jq -r '.services[]?' <<< "${record:-{\}}" 2>/dev/null || true)
gitops=$(gh "https://api.github.com/repos/$owner/$gitops_repo/git/trees/main?recursive=1" | jq -r '.tree[].path' | grep -c "^apps/$app/kustomization.yaml$" || true)
argo=$(kubectl -n argocd get application "$app" -o name 2>/dev/null || true)
mono=$([[ -d /opt/idp/apps/$app ]] && echo yes || true)
container=$(docker ps -a --filter "name=^/mono-$app$" --format '{{.ID}}')
repo=$(gh "https://api.github.com/repos/$owner/$app" 2>/dev/null | jq -r '"\(.full_name) archived=\(.archived)"' || true)
echo "app=$app registry=$([[ -n $record ]] && echo yes || echo no) gitops=$gitops argo=${argo:-no} mono-allocation=${mono:-no} container=${container:-no} repo=${repo:-none}"
[[ -n $record || $gitops != 0 || -n $argo || -n $mono || -n $container || -n $repo ]] || { echo 'nothing to remove'; exit 0; }

if [[ $apply == 1 ]]; then python3 scripts/backup-databases.py | tail -1; fi

if [[ -n $argo ]] || kubectl get namespace "demo-$app" >/dev/null 2>&1; then
  step "delete Argo Application/AppProject $app and namespace demo-$app"
  if [[ $apply == 1 ]]; then
    kubectl -n argocd delete application "$app" --ignore-not-found --wait=true --timeout=180s
    kubectl -n argocd delete appproject "$app" --ignore-not-found
    kubectl delete namespace "demo-$app" --ignore-not-found --wait=true --timeout=300s
  fi
fi
rm -f "/var/lib/idp/auto-bootstrap/$app.done" 2>/dev/null || true

if [[ $gitops != 0 ]]; then
  step "remove apps/$app from $owner/$gitops_repo"
  if [[ $apply == 1 ]]; then
    work=$(mktemp -d)
    git -c credential.helper= clone -q --depth 1 \
      "https://x-access-token:${GITHUB_SHARED_GITOPS_TOKEN}@github.com/$owner/$gitops_repo.git" "$work/g" 2>/dev/null
    git -C "$work/g" rm -rq "apps/$app"
    git -C "$work/g" -c user.name='IDP Platform' -c user.email='platform@local.test' commit -qm "chore: remove application $app"
    git -C "$work/g" push -q origin HEAD:main 2>/dev/null
    rm -rf "$work"
  fi
fi

kc_group="project-$app-readers"
step "delete Keycloak group $kc_group if present"
if [[ $apply == 1 ]]; then
  token=$(curl -fsS -d grant_type=password -d client_id=admin-cli --data-urlencode "username=$KEYCLOAK_ADMIN_USER" \
    --data-urlencode "password=$KEYCLOAK_ADMIN_PASSWORD" http://127.0.0.1:8081/realms/master/protocol/openid-connect/token | jq -r .access_token)
  gid=$(curl -fsS -H "Authorization: Bearer $token" "http://127.0.0.1:8081/admin/realms/backstage/groups?search=$kc_group&exact=true" \
    | jq -r --arg n "$kc_group" '.[] | select(.name == $n) | .id')
  [[ -z $gid ]] || curl -fsS -X DELETE -H "Authorization: Bearer $token" "http://127.0.0.1:8081/admin/realms/backstage/groups/$gid"
fi

if [[ -n $container || -n $mono ]]; then
  step "remove container mono-$app, its image and /opt/idp/apps/$app"
  if [[ $apply == 1 ]]; then
    if [[ -n $container ]]; then
      image=$(docker inspect -f '{{.Image}}' "mono-$app")
      [[ $(docker inspect -f '{{index .Config.Labels "mono.managed"}}' "mono-$app") == true ]] || { echo 'refusing unmanaged container' >&2; exit 1; }
      docker rm -f "mono-$app" >/dev/null
      docker rmi "$image" >/dev/null 2>&1 || true
    fi
    rm -rf "/opt/idp/apps/$app"
  fi
fi

if [[ -n $argo || $gitops != 0 ]]; then
  step 'refresh microservice metrics targets (OP-25)'
  [[ $apply == 1 ]] && sh k3s/provision-microservice-metrics-reader.sh >/dev/null
fi

if [[ -n $repo && $repo != *archived=true ]]; then
  step "archive GitHub repository $owner/$app"
  [[ $apply == 1 ]] && gh -X PATCH "https://api.github.com/repos/$owner/$app" -d '{"archived":true}' >/dev/null
fi

if [[ $images == 1 ]]; then
  hub_repos=("$app")
  for s in $services; do hub_repos+=("$app-$s"); done
  step "delete Docker Hub repositories: ${hub_repos[*]/#/$DOCKERHUB_ACCOUNT/}"
  if [[ $apply == 1 ]]; then
    jwt=$(jq -n --arg u "$DOCKERHUB_ACCOUNT" --arg p "$DOCKERHUB_TOKEN" '{username:$u,password:$p}' \
      | curl -fsS -H 'Content-Type: application/json' --data @- https://hub.docker.com/v2/users/login/ | jq -r .token)
    for r in "${hub_repos[@]}"; do
      curl -s -o /dev/null -X DELETE -H "Authorization: Bearer $jwt" "https://hub.docker.com/v2/repositories/$DOCKERHUB_ACCOUNT/$r/" || true
    done
  fi
fi

if [[ $release == 1 && -n $record ]]; then
  step "release name $app in the portal registry (audit rows kept)"
  [[ $apply == 1 ]] && psql_q "delete from \"portal-registry\".portal_projects where app_name = '$app'" >/dev/null
fi

echo "Catalog: an admin opens component:default/$app in the portal → ⋮ → Unregister entity."
[[ $apply == 1 ]] || echo 'Plan only. Re-run with --yes to apply.'
