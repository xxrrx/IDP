#!/bin/sh
set -eu

# Run from END/Platform. Grants Backstage read-only access to demo app
# namespaces. The API token never appears on stdout or in a command argument.
cd "$(dirname "$0")/.."
KUBECTL=${KUBECTL:-kubectl}
observer_ns=backstage-observer
observer_sa=backstage-reader
secret_dir=.secrets
token_file=$secret_dir/backstage-k3s-observer-token
ca_file=$secret_dir/backstage-k3s-server-ca.crt

k() { docker compose exec -T k3s "$KUBECTL" "$@"; }

k apply -f - <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: $observer_ns
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: $observer_sa
  namespace: $observer_ns
---
apiVersion: v1
kind: Secret
metadata:
  name: backstage-reader-token
  namespace: $observer_ns
  annotations:
    kubernetes.io/service-account.name: $observer_sa
type: kubernetes.io/service-account-token
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: backstage-demo-observer
rules:
  - apiGroups: [""]
    resources: [pods, services, events]
    verbs: [get, list, watch]
  - apiGroups: [""]
    resources: [pods/log]
    verbs: [get]
  - apiGroups: [apps]
    resources: [deployments, replicasets]
    verbs: [get, list, watch]
EOF

# Bind this ClusterRole only in namespaces created for demo apps.
namespaces=$(k get namespaces -l app.kubernetes.io/part-of -o json |
  jq -r '.items[] | select(.metadata.name | test("^demo-[a-z][a-z0-9-]*$")) | select(.metadata.labels["app.kubernetes.io/part-of"] == (.metadata.name | sub("^demo-"; ""))) | .metadata.name')
[ -n "$namespaces" ] || { echo 'No app namespaces are labelled for observation' >&2; exit 2; }
for namespace in $namespaces; do
  k apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: backstage-demo-observer
  namespace: $namespace
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: backstage-demo-observer
subjects:
  - kind: ServiceAccount
    name: $observer_sa
    namespace: $observer_ns
EOF
  k auth can-i list deployments --as="system:serviceaccount:$observer_ns:$observer_sa" -n "$namespace" |
    grep -qx yes || { echo "Observer cannot list Deployments in $namespace" >&2; exit 3; }
  k auth can-i get secrets --as="system:serviceaccount:$observer_ns:$observer_sa" -n "$namespace" |
    grep -qx no || { echo "Observer unexpectedly reads Secrets in $namespace" >&2; exit 3; }
  k auth can-i get pods/log --as="system:serviceaccount:$observer_ns:$observer_sa" -n "$namespace" |
    grep -qx yes || { echo "Observer cannot read pod logs in $namespace" >&2; exit 3; }
  k auth can-i list events --as="system:serviceaccount:$observer_ns:$observer_sa" -n "$namespace" |
    grep -qx yes || { echo "Observer cannot list Events in $namespace" >&2; exit 3; }
done
k auth can-i list pods --as="system:serviceaccount:$observer_ns:$observer_sa" -n argocd |
  grep -qx no || { echo 'Observer unexpectedly reads outside app namespaces' >&2; exit 3; }

umask 077
mkdir -p "$secret_dir"
chmod 700 "$secret_dir"
temp_token=$(mktemp "$secret_dir/.backstage-token.XXXXXX")
temp_ca=$(mktemp "$secret_dir/.backstage-ca.XXXXXX")
trap 'rm -f "$temp_token" "$temp_ca"' EXIT

attempt=0
while [ "$attempt" -lt 20 ]; do
  k -n "$observer_ns" get secret backstage-reader-token -o jsonpath='{.data.token}' |
    base64 -d > "$temp_token"
  [ -s "$temp_token" ] && break
  attempt=$((attempt + 1))
  sleep 1
done
[ -s "$temp_token" ] || { echo 'Observer token was not populated' >&2; exit 4; }

docker compose exec -T k3s sh -c \
  'cat /var/lib/rancher/k3s/server/tls/server-ca.crt' > "$temp_ca"
openssl x509 -in "$temp_ca" -noout >/dev/null

chown 1000:1000 "$temp_token"
chmod 0400 "$temp_token"
chmod 0444 "$temp_ca"
mv "$temp_token" "$token_file"
mv "$temp_ca" "$ca_file"
echo 'Backstage Kubernetes observer is provisioned for labelled demo namespaces.'
echo 'Start Backstage with k3s/compose-backstage-kubernetes.yml; token and CA remain in ignored .secrets.'
