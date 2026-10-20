#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
k() { docker compose exec -T k3s kubectl "$@"; }

k apply -f - < k3s/microservice-log-reader.yaml
namespaces=$(k get namespaces -l app.kubernetes.io/part-of -o json |
  jq -r '.items[] | select(.metadata.name | test("^demo-[a-z][a-z0-9-]*$")) | select(.metadata.labels["app.kubernetes.io/part-of"] == (.metadata.name | sub("^demo-"; ""))) | .metadata.name')
for namespace in $namespaces; do
  k apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: microservice-pod-log-reader
  namespace: $namespace
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: microservice-pod-log-reader
subjects:
  - kind: ServiceAccount
    name: microservice-log-reader
    namespace: platform-monitoring
EOF
  k auth can-i get pods --subresource=log --as=system:serviceaccount:platform-monitoring:microservice-log-reader -n "$namespace" |
    grep -qx yes
done
k auth can-i get pods --subresource=log --as=system:serviceaccount:platform-monitoring:microservice-log-reader -n argocd |
  grep -qx no
k auth can-i get secrets --as=system:serviceaccount:platform-monitoring:microservice-log-reader -n platform-monitoring |
  grep -qx no

umask 077
mkdir -p .secrets
chmod 700 .secrets
temp_token=$(mktemp .secrets/.microservice-log-token.XXXXXX)
temp_ca=$(mktemp .secrets/.microservice-log-ca.XXXXXX)
trap 'rm -f "$temp_token" "$temp_ca"' EXIT
attempt=0
while [ "$attempt" -lt 20 ]; do
  k -n platform-monitoring get secret microservice-log-reader-token -o jsonpath='{.data.token}' |
    base64 -d > "$temp_token"
  [ -s "$temp_token" ] && break
  attempt=$((attempt + 1))
  sleep 1
done
[ -s "$temp_token" ]
docker compose exec -T k3s sh -c 'cat /var/lib/rancher/k3s/server/tls/server-ca.crt' > "$temp_ca"
openssl x509 -in "$temp_ca" -noout >/dev/null
chmod 0444 "$temp_token" "$temp_ca"
mv "$temp_token" .secrets/microservice-log-reader-token
mv "$temp_ca" .secrets/microservice-k3s-server-ca.crt
echo 'Microservice log reader provisioned for labelled app namespaces.'
