#!/bin/sh
set -eu

source_container=idp-k3s-pvc-restore-fixture-source
restored_container=idp-k3s-pvc-restore-fixture-restored
source_server_volume=idp-k3s-pvc-restore-fixture-source-server
source_config_volume=idp-k3s-pvc-restore-fixture-source-config
restored_server_volume=idp-k3s-pvc-restore-fixture-restored-server
restored_config_volume=idp-k3s-pvc-restore-fixture-restored-config
fixture_network=idp-k3s-pvc-restore-fixture-network
fixture_ip=172.30.77.2
k3s_image=rancher/k3s:v1.37.1-k3s1
archive_image=node:22-alpine
namespace=local-path-restore-proof
deployment=sentinel-writer
claim=sentinel-data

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
if docker network inspect "$fixture_network" >/dev/null 2>&1; then
  echo "Refusing to reuse existing fixture network $fixture_network" >&2
  exit 2
fi

backup_dir=$(mktemp -d)
cleanup() {
  docker rm -f "$source_container" "$restored_container" >/dev/null 2>&1 || true
  docker volume rm "$source_server_volume" "$source_config_volume" \
    "$restored_server_volume" "$restored_config_volume" >/dev/null 2>&1 || true
  docker network rm "$fixture_network" >/dev/null 2>&1 || true
  rm -rf "$backup_dir"
}
trap cleanup EXIT

wait_node() {
  container=$1
  attempt=0
  until docker exec "$container" kubectl get node pvc-restore-fixture \
    -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null |
    grep -qx True; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 120 ] || { echo "$container node did not become Ready" >&2; exit 1; }
    sleep 1
  done
}

wait_workload() {
  container=$1
  attempt=0
  until docker exec "$container" kubectl -n "$namespace" get pvc "$claim" \
    -o jsonpath='{.status.phase}' 2>/dev/null | grep -qx Bound &&
    docker exec "$container" kubectl -n "$namespace" get deployment "$deployment" \
      -o jsonpath='{.status.availableReplicas}' 2>/dev/null | grep -qx 1; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 240 ] || { echo "$container workload did not become healthy" >&2; exit 1; }
    sleep 1
  done
}

docker volume create "$source_server_volume" >/dev/null
docker volume create "$source_config_volume" >/dev/null
docker network create --subnet 172.30.77.0/29 "$fixture_network" >/dev/null
docker run -d --privileged --name "$source_container" \
  --network "$fixture_network" --ip "$fixture_ip" \
  --hostname idp-k3s-pvc-restore-fixture --tmpfs /run --tmpfs /var/run \
  -v "$source_server_volume:/var/lib/rancher/k3s" \
  -v "$source_config_volume:/etc/rancher/k3s" \
  "$k3s_image" server --node-name pvc-restore-fixture \
  --disable servicelb --write-kubeconfig-mode 644 >/dev/null
wait_node "$source_container"

docker exec "$source_container" kubectl create namespace "$namespace" >/dev/null
attempt=0
until docker exec "$source_container" kubectl -n "$namespace" \
  get serviceaccount default >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 30 ] || { echo 'default ServiceAccount was not created' >&2; exit 1; }
  sleep 1
done

docker exec -i "$source_container" kubectl apply -f - >/dev/null <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: sentinel-data
  namespace: local-path-restore-proof
spec:
  storageClassName: local-path
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 8Mi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: sentinel-writer
  namespace: local-path-restore-proof
spec:
  replicas: 1
  selector:
    matchLabels:
      app: sentinel-writer
  template:
    metadata:
      labels:
        app: sentinel-writer
        portal.internal/fixture: k3s-local-path-restore
    spec:
      containers:
      - name: writer
        image: node:22-alpine
        imagePullPolicy: IfNotPresent
        command: [sh, -c]
        args:
        - |
          if [ ! -f /data/sentinel ]; then
            printf 'idp-local-path-restore-proof-v1\n' > /data/sentinel
            sha256sum /data/sentinel | awk '{print $1}' > /data/sentinel.sha256
            sync
          fi
          exec sleep 86400
        readinessProbe:
          exec:
            command: [sh, -c, 'test -s /data/sentinel && test -s /data/sentinel.sha256']
          periodSeconds: 1
        volumeMounts:
        - name: data
          mountPath: /data
      volumes:
      - name: data
        persistentVolumeClaim:
          claimName: sentinel-data
EOF
wait_workload "$source_container"

pv_name=$(docker exec "$source_container" kubectl -n "$namespace" get pvc "$claim" \
  -o jsonpath='{.spec.volumeName}')
pvc_uid=$(docker exec "$source_container" kubectl -n "$namespace" get pvc "$claim" \
  -o jsonpath='{.metadata.uid}')
pv_uid=$(docker exec "$source_container" kubectl get pv "$pv_name" \
  -o jsonpath='{.metadata.uid}')
pv_path=$(docker exec "$source_container" kubectl get pv "$pv_name" \
  -o jsonpath='{.spec.local.path}')
case "$pv_path" in
  /var/lib/rancher/k3s/storage/pvc-*) pvc_relative=${pv_path#/var/lib/rancher/k3s/} ;;
  *) echo "Unexpected local-path PV location: $pv_path" >&2; exit 1 ;;
esac
printf '%s' "$pvc_relative" | grep -Eq '^storage/pvc-[A-Za-z0-9._-]+$' || {
  echo "Unsafe local-path relative path: $pvc_relative" >&2
  exit 1
}
docker exec "$source_container" test -f "$pv_path/sentinel"

source_pod_uid=$(docker exec "$source_container" kubectl -n "$namespace" get pod \
  -l app=sentinel-writer -o jsonpath='{.items[0].metadata.uid}')
source_checksum=$(docker exec "$source_container" kubectl -n "$namespace" exec \
  deployment/"$deployment" -- sha256sum /data/sentinel | awk '{print $1}')
stored_checksum=$(docker exec "$source_container" kubectl -n "$namespace" exec \
  deployment/"$deployment" -- cat /data/sentinel.sha256)
[ "$source_checksum" = "$stored_checksum" ]
docker exec "$source_container" kubectl -n "$namespace" exec \
  deployment/"$deployment" -- sync

# Stop K3s before archiving SQLite and PVC data. In this Compose topology the
# local-path directory is under the server volume, but it is archived as a
# separate artifact so its scope and restore are explicit.
docker stop -t 30 "$source_container" >/dev/null
[ "$(docker inspect -f '{{.State.Running}}' "$source_container")" = false ]
docker run --rm -v "$source_server_volume:/source:ro" \
  -v "$backup_dir:/backup" "$archive_image" \
  sh -c 'cd /source && tar --exclude=./storage -czf /backup/k3s-metadata.tgz .' >/dev/null
docker run --rm -e PVC_RELATIVE="$pvc_relative" \
  -v "$source_server_volume:/source:ro" -v "$backup_dir:/backup" \
  "$archive_image" sh -c \
  'cd /source && tar -czf /backup/local-path-pvc.tgz "$PVC_RELATIVE"' >/dev/null
[ -s "$backup_dir/k3s-metadata.tgz" ]
[ -s "$backup_dir/local-path-pvc.tgz" ]
metadata_sha=$(sha256sum "$backup_dir/k3s-metadata.tgz" | awk '{print $1}')
pvc_archive_sha=$(sha256sum "$backup_dir/local-path-pvc.tgz" | awk '{print $1}')
# Release the fixture IP only after the stopped source has been archived. The
# restored server keeps the persisted node identity and therefore must use the
# same kubelet endpoint for workload-health checks.
docker rm "$source_container" >/dev/null

docker volume create "$restored_server_volume" >/dev/null
docker volume create "$restored_config_volume" >/dev/null
docker run --rm -v "$restored_server_volume:/restore" \
  -v "$backup_dir:/backup:ro" "$archive_image" sh -c \
  'cd /restore && tar -xzf /backup/k3s-metadata.tgz && tar -xzf /backup/local-path-pvc.tgz' >/dev/null

docker run -d --privileged --name "$restored_container" \
  --network "$fixture_network" --ip "$fixture_ip" \
  --hostname idp-k3s-pvc-restore-fixture --tmpfs /run --tmpfs /var/run \
  -v "$restored_server_volume:/var/lib/rancher/k3s" \
  -v "$restored_config_volume:/etc/rancher/k3s" \
  "$k3s_image" server --node-name pvc-restore-fixture \
  --disable servicelb --write-kubeconfig-mode 644 >/dev/null
wait_node "$restored_container"

# Ready/Available conditions are part of the restored datastore and may be
# stale until the new kubelet has reconciled. Delete the persisted source Pod
# and require a different, actually Ready Pod before reading the volume.
docker exec "$restored_container" kubectl -n "$namespace" delete pod \
  -l app=sentinel-writer --wait=false >/dev/null
attempt=0
recovered_pod_uid=$source_pod_uid
until [ -n "$recovered_pod_uid" ] && [ "$recovered_pod_uid" != "$source_pod_uid" ] &&
  docker exec "$restored_container" kubectl -n "$namespace" get pod \
    -l app=sentinel-writer -o jsonpath='{.items[0].status.conditions[?(@.type=="Ready")].status}' \
    2>/dev/null | grep -qx True; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 180 ] || { echo 'restored workload did not reconcile to a Ready pod' >&2; exit 1; }
  sleep 1
  recovered_pod_uid=$(docker exec "$restored_container" kubectl -n "$namespace" get pod \
    -l app=sentinel-writer -o jsonpath='{.items[0].metadata.uid}' 2>/dev/null || true)
done
wait_workload "$restored_container"

[ "$(docker exec "$restored_container" kubectl -n "$namespace" get pvc "$claim" -o jsonpath='{.metadata.uid}')" = "$pvc_uid" ]
[ "$(docker exec "$restored_container" kubectl get pv "$pv_name" -o jsonpath='{.metadata.uid}')" = "$pv_uid" ]
[ "$(docker exec "$restored_container" kubectl get pv "$pv_name" -o jsonpath='{.spec.local.path}')" = "$pv_path" ]
restored_checksum=$(docker exec "$restored_container" kubectl -n "$namespace" exec \
  deployment/"$deployment" -- sha256sum /data/sentinel | awk '{print $1}')
[ "$restored_checksum" = "$source_checksum" ]
[ "$(docker exec "$restored_container" kubectl -n "$namespace" exec deployment/"$deployment" -- cat /data/sentinel)" = idp-local-path-restore-proof-v1 ]

old_restored_pod_uid=$recovered_pod_uid
docker exec "$restored_container" kubectl -n "$namespace" delete pod \
  -l app=sentinel-writer --wait=false >/dev/null
attempt=0
new_restored_pod_uid=$old_restored_pod_uid
until [ -n "$new_restored_pod_uid" ] && [ "$new_restored_pod_uid" != "$old_restored_pod_uid" ] &&
  docker exec "$restored_container" kubectl -n "$namespace" get deployment "$deployment" \
    -o jsonpath='{.status.availableReplicas}' 2>/dev/null | grep -qx 1; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 120 ] || { echo 'replacement pod did not become Ready' >&2; exit 1; }
  sleep 1
  new_restored_pod_uid=$(docker exec "$restored_container" kubectl -n "$namespace" get pod \
    -l app=sentinel-writer -o jsonpath='{.items[0].metadata.uid}' 2>/dev/null || true)
done
recreated_checksum=$(docker exec "$restored_container" kubectl -n "$namespace" exec \
  deployment/"$deployment" -- sha256sum /data/sentinel | awk '{print $1}')
[ "$recreated_checksum" = "$source_checksum" ]

printf 'local-path PVC restore: PASS metadata_sha=%s pvc_archive_sha=%s pvc_uid=%s pv_uid=%s source_pod_uid=%s recreated_pod_uid=%s sentinel_sha=%s pv_path=%s\n' \
  "$metadata_sha" "$pvc_archive_sha" "$pvc_uid" "$pv_uid" \
  "$source_pod_uid" "$new_restored_pod_uid" "$source_checksum" "$pv_path"
