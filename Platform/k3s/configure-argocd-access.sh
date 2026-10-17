#!/bin/sh
set -eu

: "${ARGOCD_PUBLIC_URL:?ARGOCD_PUBLIC_URL is required}"
: "${KEYCLOAK_ISSUER:?KEYCLOAK_ISSUER is required}"
: "${ARGOCD_CLIENT_SECRET_FILE:?ARGOCD_CLIENT_SECRET_FILE is required}"
KUBECTL=${KUBECTL:-kubectl}
KUBECONFIG_PATH=${KUBECONFIG_PATH:-/etc/rancher/k3s/k3s.yaml}
KUBE_SERVER=${KUBE_SERVER:-https://k3s:6443}
k() { "$KUBECTL" --kubeconfig "$KUBECONFIG_PATH" --server "$KUBE_SERVER" "$@"; }

[ -r "$ARGOCD_CLIENT_SECRET_FILE" ] || exit 2
jq -n --rawfile secret "$ARGOCD_CLIENT_SECRET_FILE" '{stringData:{"oidc.keycloak.clientSecret":($secret|rtrimstr("\n"))}}' |
  k -n argocd patch secret argocd-secret --type merge --patch-file /dev/stdin >/dev/null

# Keycloak's direct client protocol mapper emits the groups claim. "groups" is
# not an OAuth client scope in this realm and requesting it causes invalid_scope.
oidc_config=$(printf 'name: Keycloak\nissuer: %s\nclientID: argocd\nclientSecret: $oidc.keycloak.clientSecret\nrequestedScopes:\n  - openid\n  - profile\n  - email\n' "$KEYCLOAK_ISSUER")
jq -n --arg url "$ARGOCD_PUBLIC_URL" --arg oidc "$oidc_config" \
  '{data:{url:$url,"oidc.config":$oidc}}' |
  k -n argocd patch configmap argocd-cm --type merge --patch-file /dev/stdin >/dev/null
printf '%s\n' '{"data":{"policy.default":"role:none","policy.matchMode":"glob","scopes":"[groups]","policy.csv":"g, /platform-admins, role:admin\n"}}' |
  k -n argocd patch configmap argocd-rbac-cm --type merge --patch-file /dev/stdin >/dev/null
k -n argocd rollout restart deployment argocd-server >/dev/null
k -n argocd rollout status deployment argocd-server --timeout=3m
