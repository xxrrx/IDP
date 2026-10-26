#!/bin/sh
set -eu

source_container=idp-k3s-restore-fixture-source
restored_container=idp-k3s-restore-fixture-restored
source_server_volume=idp-k3s-restore-fixture-source-server
source_config_volume=idp-k3s-restore-fixture-source-config
restored_server_volume=idp-k3s-restore-fixture-restored-server
restored_config_volume=idp-k3s-restore-fixture-restored-config
k3s_image=rancher/k3s:v1.37.1-k3s1
archive_image=node:22-alpine

for container in "$source_container" "$restored_container"; do
  if docker container inspect "$container" >/dev/null 2>&1; then
    echo "Refusing to reuse existing fixture container $container" >&2
    exit 2
  fi
done
for volume in "$source_server_volume" "$source_config_volume" \
  "$restored_server_volume" "$restored_config_volume"; do
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    echo "Refusing to reuse existing fixture volume $volume" >&2
    exit 2
  fi
done

backup_dir=$(mktemp -d)
cleanup() {
  docker rm -f "$source_container" "$restored_container" >/dev/null 2>&1 || true
  docker volume rm "$source_server_volume" "$source_config_volume" \
    "$restored_server_volume" "$restored_config_volume" >/dev/null 2>&1 || true
  rm -rf "$backup_dir"
}
trap cleanup EXIT

docker volume create "$source_server_volume" >/dev/null
docker volume create "$source_config_volume" >/dev/null
docker run -d --privileged --name "$source_container" \
  --hostname idp-k3s-restore-fixture --tmpfs /run --tmpfs /var/run \
  -v "$source_server_volume:/var/lib/rancher/k3s" \
  -v "$source_config_volume:/etc/rancher/k3s" \
  "$k3s_image" server --node-name restore-fixture \
  --disable servicelb --write-kubeconfig-mode 644 >/dev/null

attempt=0
until docker exec "$source_container" kubectl get node restore-fixture \
  -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null |
  grep -qx True; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 90 ] || { echo 'source K3s fixture did not become Ready' >&2; exit 1; }
  sleep 1
done

docker exec -i "$source_container" kubectl apply -f - >/dev/null <<'EOF'
apiVersion: v1
kind: Namespace
metadata:
  name: restore-proof
  labels:
    portal.internal/fixture: k3s-volume-restore
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: restore-proof
  namespace: restore-proof
  labels:
    portal.internal/fixture: k3s-volume-restore
data:
  checkpoint: publish-and-reserve-completed
  expected-next-step: provision-actions-secrets
EOF

namespace_uid=$(docker exec "$source_container" kubectl get namespace restore-proof \
  -o jsonpath='{.metadata.uid}')
configmap_uid=$(docker exec "$source_container" kubectl -n restore-proof \
  get configmap restore-proof -o jsonpath='{.metadata.uid}')
[ -n "$namespace_uid" ]
[ -n "$configmap_uid" ]

# The server is stopped before reading its SQLite/token volume. The config
# volume is intentionally not treated as the datastore recovery point.
docker stop -t 30 "$source_container" >/dev/null
[ "$(docker inspect -f '{{.State.Running}}' "$source_container")" = false ]
docker run --rm -v "$source_server_volume:/source:ro" \
  -v "$backup_dir:/backup" "$archive_image" \
  sh -c 'cd /source && tar -czf /backup/k3s-server.tgz .' >/dev/null
[ -s "$backup_dir/k3s-server.tgz" ]
archive_sha=$(sha256sum "$backup_dir/k3s-server.tgz" | awk '{print $1}')

docker volume create "$restored_server_volume" >/dev/null
docker volume create "$restored_config_volume" >/dev/null
docker run --rm -v "$restored_server_volume:/restore" \
  -v "$backup_dir:/backup:ro" "$archive_image" \
  sh -c 'cd /restore && tar -xzf /backup/k3s-server.tgz' >/dev/null

docker run -d --privileged --name "$restored_container" \
  --hostname idp-k3s-restore-fixture --tmpfs /run --tmpfs /var/run \
  -v "$restored_server_volume:/var/lib/rancher/k3s" \
  -v "$restored_config_volume:/etc/rancher/k3s" \
  "$k3s_image" server --node-name restore-fixture \
  --disable servicelb --write-kubeconfig-mode 644 >/dev/null

attempt=0
until docker exec "$restored_container" kubectl get node restore-fixture \
  -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null |
  grep -qx True; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 90 ] || { echo 'restored K3s fixture did not become Ready' >&2; exit 1; }
  sleep 1
done

restored_namespace_uid=$(docker exec "$restored_container" kubectl \
  get namespace restore-proof -o jsonpath='{.metadata.uid}')
restored_configmap_uid=$(docker exec "$restored_container" kubectl \
  -n restore-proof get configmap restore-proof -o jsonpath='{.metadata.uid}')
restored_checkpoint=$(docker exec "$restored_container" kubectl \
  -n restore-proof get configmap restore-proof -o jsonpath='{.data.checkpoint}')
restored_next_step=$(docker exec "$restored_container" kubectl \
  -n restore-proof get configmap restore-proof \
  -o jsonpath='{.data.expected-next-step}')

[ "$restored_namespace_uid" = "$namespace_uid" ]
[ "$restored_configmap_uid" = "$configmap_uid" ]
[ "$restored_checkpoint" = publish-and-reserve-completed ]
[ "$restored_next_step" = provision-actions-secrets ]
printf 'offline K3s volume restore: PASS archive_sha=%s namespace_uid=%s configmap_uid=%s\n' \
  "$archive_sha" "$namespace_uid" "$configmap_uid"
