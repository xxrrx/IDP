#!/bin/sh
set -eu

k3s_container=idp-kubernetes-evidence-fixture
server_volume=idp-kubernetes-evidence-fixture-server
config_volume=idp-kubernetes-evidence-fixture-config
k3s_image=rancher/k3s:v1.37.1-k3s1
base_image=node@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914

if docker container inspect "$k3s_container" >/dev/null 2>&1; then
  echo "Refusing to reuse existing fixture container $k3s_container" >&2
  exit 2
fi
for volume in "$server_volume" "$config_volume"; do
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    echo "Refusing to reuse existing fixture volume $volume" >&2
    exit 2
  fi
done

workdir=$(mktemp -d)
chmod 700 "$workdir"
cleanup() {
  docker rm -f "$k3s_container" >/dev/null 2>&1 || true
  docker volume rm "$server_volume" "$config_volume" >/dev/null 2>&1 || true
  find "$workdir" -type f -exec unlink {} \; 2>/dev/null || true
  find "$workdir" -depth -type d -exec rmdir {} \; 2>/dev/null || true
}
trap cleanup EXIT

image_context=$workdir/image
mkdir -p "$image_context"
cat > "$image_context/Dockerfile" <<EOF
FROM $base_image
ARG FIXTURE_MODE
ENV FIXTURE_MODE=\$FIXTURE_MODE
COPY server.js /fixture/server.js
CMD ["node", "/fixture/server.js"]
EOF
cat > "$image_context/server.js" <<'EOF'
if (process.env.FIXTURE_MODE === 'bad') process.exit(17);
require('http').createServer((request, response) => {
  if (request.url === '/health') return response.end('healthy');
  response.statusCode = 404; response.end('not-found');
}).listen(8080, '0.0.0.0');
EOF

for mode in good bad; do
  docker buildx build --platform linux/amd64 --build-arg "FIXTURE_MODE=$mode" \
    -t "docker.io/idp-fixture/workload-evidence:$mode" \
    --output "type=oci,dest=$workdir/image-$mode.tar" \
    --metadata-file "$workdir/image-$mode.json" "$image_context" >/dev/null
done
good_digest=$(jq -r '."containerimage.digest"' "$workdir/image-good.json")
bad_digest=$(jq -r '."containerimage.digest"' "$workdir/image-bad.json")
[ "$good_digest" != "$bad_digest" ]
good_ref="docker.io/idp-fixture/workload-evidence@$good_digest"
bad_ref="docker.io/idp-fixture/workload-evidence@$bad_digest"

docker volume create "$server_volume" >/dev/null
docker volume create "$config_volume" >/dev/null
docker run -d --privileged --name "$k3s_container" \
  -p 127.0.0.1:16444:6443 --tmpfs /run --tmpfs /var/run \
  -v "$server_volume:/var/lib/rancher/k3s" \
  -v "$config_volume:/etc/rancher/k3s" \
  "$k3s_image" server --node-name workload-evidence-fixture \
  --disable traefik --disable servicelb --tls-san 127.0.0.1 \
  --write-kubeconfig-mode 644 >/dev/null

attempt=0
until docker exec "$k3s_container" kubectl get node workload-evidence-fixture \
  -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null |
  grep -qx True; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 120 ] || { echo 'fixture K3s did not become Ready' >&2; exit 1; }
  sleep 1
done

for mode in good bad; do
  docker cp "$workdir/image-$mode.tar" "$k3s_container:/tmp/image-$mode.tar"
  docker exec "$k3s_container" ctr --address /run/k3s/containerd/containerd.sock \
    --namespace k8s.io images import "/tmp/image-$mode.tar" >/dev/null
  docker exec "$k3s_container" rm "/tmp/image-$mode.tar"
done
docker exec "$k3s_container" ctr --address /run/k3s/containerd/containerd.sock \
  --namespace k8s.io images tag docker.io/idp-fixture/workload-evidence:good "$good_ref" >/dev/null
docker exec "$k3s_container" ctr --address /run/k3s/containerd/containerd.sock \
  --namespace k8s.io images tag docker.io/idp-fixture/workload-evidence:bad "$bad_ref" >/dev/null

docker exec -i "$k3s_container" kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: demo-incident
---
apiVersion: v1
kind: Namespace
metadata:
  name: demo-other
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: workload-evidence-reader
  namespace: demo-incident
---
apiVersion: v1
kind: Secret
metadata:
  name: workload-evidence-reader-token
  namespace: demo-incident
  annotations:
    kubernetes.io/service-account.name: workload-evidence-reader
type: kubernetes.io/service-account-token
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: workload-evidence-reader
  namespace: demo-incident
rules:
- apiGroups: [""]
  resources: [pods, events]
  verbs: [get, list]
- apiGroups: [apps]
  resources: [deployments]
  verbs: [get, list]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: workload-evidence-reader
  namespace: demo-incident
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: workload-evidence-reader
subjects:
- kind: ServiceAccount
  name: workload-evidence-reader
  namespace: demo-incident
EOF

apply_deployment() {
  namespace=$1 name=$2 service=$3 image=$4
  docker exec -i "$k3s_container" kubectl apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: $name
  namespace: $namespace
  labels:
    app.kubernetes.io/part-of: ${name%-*}
    app.kubernetes.io/name: $name
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: $name
  template:
    metadata:
      labels:
        app.kubernetes.io/part-of: ${name%-*}
        app.kubernetes.io/name: $name
    spec:
      containers:
      - name: $service
        image: $image
        imagePullPolicy: IfNotPresent
        resources:
          requests: {cpu: 5m, memory: 16Mi}
          limits: {cpu: 100m, memory: 64Mi}
        readinessProbe:
          httpGet: {path: /health, port: 8080}
          periodSeconds: 1
EOF
}

apply_deployment demo-incident incident-api api "$bad_ref"
apply_deployment demo-incident incident-worker worker "$good_ref"
apply_deployment demo-other other-api api "$good_ref"
docker exec "$k3s_container" kubectl -n demo-incident rollout status \
  deployment/incident-worker --timeout=120s >/dev/null
docker exec "$k3s_container" kubectl -n demo-other rollout status \
  deployment/other-api --timeout=120s >/dev/null

attempt=0
until restarts=$(docker exec "$k3s_container" kubectl -n demo-incident get pod \
  -l app.kubernetes.io/name=incident-api \
  -o jsonpath='{.items[0].status.containerStatuses[0].restartCount}' 2>/dev/null || true) &&
  [ "${restarts:-0}" -ge 1 ] &&
  docker exec "$k3s_container" kubectl -n demo-incident get pod \
    -l app.kubernetes.io/name=incident-api \
    -o jsonpath='{.items[0].status.containerStatuses[0].state.waiting.reason}{.items[0].status.containerStatuses[0].state.terminated.reason}' 2>/dev/null |
    grep -Eq 'CrashLoopBackOff|Error' &&
  docker exec "$k3s_container" kubectl -n demo-incident get events \
    --field-selector reason=BackOff -o name 2>/dev/null | grep -q .; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 120 ] || { echo 'bad rollout did not reach bounded CrashLoopBackOff evidence' >&2; exit 1; }
  sleep 1
done

token_file=$workdir/token
ca_file=$workdir/ca.crt
attempt=0
until docker exec "$k3s_container" kubectl -n demo-incident get secret \
  workload-evidence-reader-token -o jsonpath='{.data.token}' 2>/dev/null |
  base64 -d > "$token_file" && [ -s "$token_file" ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 30 ] || { echo 'fixture ServiceAccount token unavailable' >&2; exit 1; }
  sleep 1
done
docker cp "$k3s_container:/var/lib/rancher/k3s/server/tls/server-ca.crt" "$ca_file" >/dev/null
chmod 600 "$token_file" "$ca_file"

run_reader_case() {
  fixture_case=$1 expected_image=$2
  (
    cd backstage
    KUBERNETES_WORKLOAD_TEST_URL=https://127.0.0.1:16444 \
    KUBERNETES_WORKLOAD_TEST_TOKEN_FILE="$token_file" \
    KUBERNETES_WORKLOAD_TEST_CA_FILE="$ca_file" \
    KUBERNETES_WORKLOAD_TEST_IMAGE="$expected_image" \
    KUBERNETES_WORKLOAD_TEST_CASE="$fixture_case" \
    CI=true yarn workspace backend test --runInBand --forceExit \
      src/kubernetesWorkloads.integration.test.ts
  )
}

sibling_before=$(docker exec "$k3s_container" kubectl -n demo-incident get deployment incident-worker \
  -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.status.availableReplicas}')
other_before=$(docker exec "$k3s_container" kubectl -n demo-other get deployment other-api \
  -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.status.availableReplicas}')
run_reader_case bad "$bad_ref"

apply_deployment demo-incident incident-api api "$good_ref"
docker exec "$k3s_container" kubectl -n demo-incident rollout status \
  deployment/incident-api --timeout=120s >/dev/null
run_reader_case recovery "$good_ref"

[ "$(docker exec "$k3s_container" kubectl -n demo-incident get deployment incident-worker -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.status.availableReplicas}')" = "$sibling_before" ]
[ "$(docker exec "$k3s_container" kubectl -n demo-other get deployment other-api -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.status.availableReplicas}')" = "$other_before" ]
printf 'Kubernetes bad rollout evidence: PASS bad_image=%s good_image=%s restarts=%s recovery=Available unrelated=unchanged\n' \
  "$bad_digest" "$good_digest" "$restarts"
