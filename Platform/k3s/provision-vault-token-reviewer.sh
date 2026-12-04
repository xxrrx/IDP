#!/bin/sh
set -eu

# Run from END/Platform. Creates the service account Vault's kubernetes auth
# method uses to call TokenReview, and stores its token in ignored .secrets.
# The token never appears on stdout or in a command argument.
cd "$(dirname "$0")/.."
KUBECTL=${KUBECTL:-kubectl}
reviewer_ns=kube-system
reviewer_sa=vault-token-reviewer
secret_dir=.secrets
token_file=$secret_dir/vault-token-reviewer-token

k() { docker compose exec -T k3s "$KUBECTL" "$@"; }

k apply -f - <<YAML
apiVersion: v1
kind: ServiceAccount
metadata:
  name: $reviewer_sa
  namespace: $reviewer_ns
---
apiVersion: v1
kind: Secret
metadata:
  name: $reviewer_sa-token
  namespace: $reviewer_ns
  annotations:
    kubernetes.io/service-account.name: $reviewer_sa
type: kubernetes.io/service-account-token
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: vault-token-reviewer
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: system:auth-delegator
subjects:
  - kind: ServiceAccount
    name: $reviewer_sa
    namespace: $reviewer_ns
YAML

as="system:serviceaccount:$reviewer_ns:$reviewer_sa"
k auth can-i create tokenreviews.authentication.k8s.io --as="$as" | grep -qx yes ||
  { echo 'Reviewer cannot create TokenReviews' >&2; exit 3; }
k auth can-i get secrets --as="$as" -A | grep -qx no ||
  { echo 'Reviewer unexpectedly reads Secrets' >&2; exit 3; }

umask 077
mkdir -p "$secret_dir"
chmod 700 "$secret_dir"
temp_token=$(mktemp "$secret_dir/.vault-reviewer.XXXXXX")
trap 'rm -f "$temp_token"' EXIT
attempt=0
while [ "$attempt" -lt 20 ]; do
  k -n "$reviewer_ns" get secret "$reviewer_sa-token" -o jsonpath='{.data.token}' |
    base64 -d > "$temp_token"
  [ -s "$temp_token" ] && break
  attempt=$((attempt + 1))
  sleep 1
done
[ -s "$temp_token" ] || { echo 'Reviewer token was not populated' >&2; exit 4; }
chmod 0400 "$temp_token"
mv "$temp_token" "$token_file"
echo "Vault token reviewer provisioned; token stored in $token_file."
