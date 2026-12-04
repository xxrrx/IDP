#!/bin/sh
set -eu

# Run from END/Platform. Lets Backstage's Runtime config "Apply" force-sync
# ExternalSecrets and restart Deployments, only inside labelled demo app
# namespaces. It cannot read Secrets. The token never reaches stdout.
cd "$(dirname "$0")/.."
KUBECTL=${KUBECTL:-kubectl}
sa_ns=backstage-observer
sa=backstage-runtime-restarter
secret_dir=.secrets
token_file=$secret_dir/backstage-k3s-restarter-token

k() { docker compose exec -T k3s "$KUBECTL" "$@"; }

k apply -f - <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: $sa_ns
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: $sa
  namespace: $sa_ns
---
apiVersion: v1
kind: Secret
metadata:
  name: $sa-token
  namespace: $sa_ns
  annotations:
    kubernetes.io/service-account.name: $sa
type: kubernetes.io/service-account-token
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: backstage-runtime-restarter
rules:
  - apiGroups: [apps]
    resources: [deployments]
    verbs: [get, list, patch]
  - apiGroups: [external-secrets.io]
    resources: [externalsecrets]
    verbs: [get, list, patch]
EOF

namespaces=$(k get namespaces -l app.kubernetes.io/part-of -o json |
  jq -r '.items[] | select(.metadata.name | test("^demo-[a-z][a-z0-9-]*$")) | select(.metadata.labels["app.kubernetes.io/part-of"] == (.metadata.name | sub("^demo-"; ""))) | .metadata.name')
as="system:serviceaccount:$sa_ns:$sa"
for namespace in $namespaces; do
  k apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: backstage-runtime-restarter
  namespace: $namespace
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: backstage-runtime-restarter
subjects:
  - kind: ServiceAccount
    name: $sa
    namespace: $sa_ns
EOF
  k auth can-i patch deployments --as="$as" -n "$namespace" | grep -qx yes ||
    { echo "Restarter cannot patch Deployments in $namespace" >&2; exit 3; }
  k auth can-i get secrets --as="$as" -n "$namespace" | grep -qx no ||
    { echo "Restarter unexpectedly reads Secrets in $namespace" >&2; exit 3; }
  k auth can-i delete deployments --as="$as" -n "$namespace" | grep -qx no ||
    { echo "Restarter unexpectedly deletes Deployments in $namespace" >&2; exit 3; }
done
k auth can-i patch deployments --as="$as" -n argocd | grep -qx no ||
  { echo 'Restarter unexpectedly acts outside app namespaces' >&2; exit 3; }

umask 077
mkdir -p "$secret_dir"
chmod 700 "$secret_dir"
temp_token=$(mktemp "$secret_dir/.restarter-token.XXXXXX")
trap 'rm -f "$temp_token"' EXIT
attempt=0
while [ "$attempt" -lt 20 ]; do
  k -n "$sa_ns" get secret "$sa-token" -o jsonpath='{.data.token}' | base64 -d > "$temp_token"
  [ -s "$temp_token" ] && break
  attempt=$((attempt + 1))
  sleep 1
done
[ -s "$temp_token" ] || { echo 'Restarter token was not populated' >&2; exit 4; }
chown 1000:1000 "$temp_token"
chmod 0400 "$temp_token"
mv "$temp_token" "$token_file"
echo "Backstage runtime restarter provisioned for: $(echo $namespaces)"
