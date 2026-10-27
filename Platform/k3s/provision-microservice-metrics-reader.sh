#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
k() { docker compose exec -T k3s kubectl "$@"; }
secrets_dir=${METRICS_SECRETS_DIR:-.secrets}
targets_dir=${METRICS_TARGETS_DIR:-$secrets_dir/microservice-metrics-targets}

k apply -f - < k3s/microservice-metrics-reader.yaml

# Rebuild managed namespaced grants so removed Services or namespace labels do
# not leave stale proxy access behind.
k get rolebindings -A -l portal.internal/metrics-reader=true -o json |
  jq -r '.items[] | [.metadata.namespace, .metadata.name] | @tsv' |
  while IFS="$(printf '\t')" read -r namespace binding; do
    [ -n "$namespace" ] || continue
    k -n "$namespace" delete rolebinding "$binding"
    k -n "$namespace" delete role microservice-metrics-reader --ignore-not-found
  done

umask 077
mkdir -p "$secrets_dir"
chmod 700 "$secrets_dir"
mkdir -p "$targets_dir"
# file_sd targets contain no credential and must be traversable by the
# unprivileged Prometheus user through the read-only directory bind mount.
chmod 755 "$targets_dir"
targets=$(mktemp "$targets_dir/.microservice-metrics-targets.XXXXXX")
token=$(mktemp "$secrets_dir/.microservice-metrics-token.XXXXXX")
ca=$(mktemp "$secrets_dir/.microservice-metrics-ca.XXXXXX")
trap 'rm -f "$targets" "$token" "$ca"' EXIT
printf '[' > "$targets"
separator=

namespaces=$(k get namespaces -l app.kubernetes.io/part-of -o json |
  jq -r '.items[] | select(.metadata.name | test("^demo-[a-z][a-z0-9-]*$")) | select(.metadata.labels["app.kubernetes.io/part-of"] == (.metadata.name | sub("^demo-"; ""))) | .metadata.name')
for namespace in $namespaces; do
  app=${namespace#demo-}
  services=$(k -n "$namespace" get services -o json | jq -r --arg app "$app" '
    .items[] |
    select(.metadata.annotations["prometheus.io/scrape"] == "true") |
    select(.metadata.annotations["prometheus.io/path"] == "/metrics") |
    select(.metadata.annotations["prometheus.io/port"] == "9090") |
    select(.metadata.labels["app.kubernetes.io/part-of"] == $app) |
    select(any(.spec.ports[]; .name == "metrics" and .port == 9090)) |
    select(.metadata.name | startswith($app + "-")) |
    .metadata.name |
    select(test("^[a-z][a-z0-9-]*-[a-z][a-z0-9-]*$"))')
  [ -n "$services" ] || continue

  resource_names=$(printf '%s\n' "$services" | jq -R '"http:" + . + ":metrics"' | jq -s .)
  k apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: microservice-metrics-reader
  namespace: $namespace
  labels:
    portal.internal/metrics-reader: "true"
rules:
  - apiGroups: [""]
    resources: ["services/proxy"]
    resourceNames: $resource_names
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: microservice-metrics-reader
  namespace: $namespace
  labels:
    portal.internal/metrics-reader: "true"
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: microservice-metrics-reader
subjects:
  - kind: ServiceAccount
    name: microservice-metrics-reader
    namespace: platform-monitoring
EOF

  for service in $services; do
    k auth can-i get "services/http:$service:metrics" --subresource=proxy \
      --as=system:serviceaccount:platform-monitoring:microservice-metrics-reader \
      -n "$namespace" | grep -qx yes
    printf '%s{"targets":["k3s:6443"],"labels":{"__metrics_path__":"/api/v1/namespaces/%s/services/http:%s:metrics/proxy/metrics","portal_scope":"validated-demo-service","namespace":"%s","app":"%s","service":"%s"}}' \
      "$separator" "$namespace" "$service" "$namespace" "$app" "${service#"$app"-}" >> "$targets"
    separator=,
  done
done
printf ']\n' >> "$targets"
jq -e . "$targets" >/dev/null

k auth can-i get services --subresource=proxy \
  --as=system:serviceaccount:platform-monitoring:microservice-metrics-reader \
  -n argocd | grep -qx no
k auth can-i get secrets \
  --as=system:serviceaccount:platform-monitoring:microservice-metrics-reader \
  -n platform-monitoring | grep -qx no

attempt=0
while [ "$attempt" -lt 20 ]; do
  k -n platform-monitoring get secret microservice-metrics-reader-token -o jsonpath='{.data.token}' |
    base64 -d > "$token"
  [ -s "$token" ] && break
  attempt=$((attempt + 1))
  sleep 1
done
[ -s "$token" ]
docker compose exec -T k3s sh -c 'cat /var/lib/rancher/k3s/server/tls/server-ca.crt' > "$ca"
openssl x509 -in "$ca" -noout >/dev/null
chmod 0444 "$targets" "$token" "$ca"
mv "$targets" "$targets_dir/microservice-metrics-targets.json"
mv "$token" "$secrets_dir/microservice-metrics-reader-token"
mv "$ca" "$secrets_dir/microservice-k3s-server-ca.crt"
echo 'Prometheus targets generated for annotated Services in labelled demo namespaces.'
