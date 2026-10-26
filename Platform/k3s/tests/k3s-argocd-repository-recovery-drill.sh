#!/bin/sh
set -eu

k3s_container=idp-argocd-recovery-fixture-k3s
repo_container=idp-argocd-recovery-fixture-repo
server_volume=idp-argocd-recovery-fixture-server
config_volume=idp-argocd-recovery-fixture-config
fixture_network=idp-argocd-recovery-fixture-network
k3s_image=rancher/k3s:v1.37.1-k3s1
repo_image=node:22-alpine
argocd_version=v3.5.4
k3s_ip=172.30.78.2
repo_ip=172.30.78.3
repo_url=http://172.30.78.3:3000/recovery.git
workload_image=node@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914

for container in "$k3s_container" "$repo_container"; do
  if docker container inspect "$container" >/dev/null 2>&1; then
    echo "Refusing to reuse existing fixture container $container" >&2
    exit 2
  fi
done
for volume in "$server_volume" "$config_volume"; do
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    echo "Refusing to reuse existing fixture volume $volume" >&2
    exit 2
  fi
done
if docker network inspect "$fixture_network" >/dev/null 2>&1; then
  echo "Refusing to reuse existing fixture network $fixture_network" >&2
  exit 2
fi

workdir=$(mktemp -d)
chmod 700 "$workdir"
cleanup() {
  docker rm -f "$k3s_container" "$repo_container" >/dev/null 2>&1 || true
  docker volume rm "$server_volume" "$config_volume" >/dev/null 2>&1 || true
  docker network rm "$fixture_network" >/dev/null 2>&1 || true
  rm -rf "$workdir"
}
trap cleanup EXIT

repo_user=fixture-reader
repo_password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
repo_root=$workdir/repository
seed=$workdir/seed
mkdir -p "$repo_root" "$seed/apps/recovery-proof" "$seed/apps/isolation-proof"
git init -q --bare --initial-branch=main "$repo_root/recovery.git"
git -C "$seed" init -q --initial-branch=main
git -C "$seed" config user.name recovery-fixture
git -C "$seed" config user.email recovery-fixture@invalid.example
write_workload() {
  output=$1 namespace_name=$2 workload_name=$3 version=$4
  cat > "$output" <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: $workload_name
  namespace: $namespace_name
spec:
  replicas: 1
  selector:
    matchLabels:
      app: $workload_name
  template:
    metadata:
      labels:
        app: $workload_name
    spec:
      containers:
      - name: http
        image: $workload_image
        imagePullPolicy: IfNotPresent
        command: [node, -e]
        args:
        - |
          const http = require('http');
          http.createServer((request, response) => {
            if (request.url === '/health') return response.end('healthy');
            if (request.url === '/version') return response.end(process.env.VERSION);
            response.statusCode = 404; response.end('not-found');
          }).listen(3000, '0.0.0.0');
        env:
        - name: VERSION
          value: $version
        readinessProbe:
          httpGet:
            path: /health
            port: 3000
          periodSeconds: 1
      volumes: []
---
apiVersion: v1
kind: Service
metadata:
  name: $workload_name
  namespace: $namespace_name
spec:
  selector:
    app: $workload_name
  ports:
  - name: http
    port: 3000
    targetPort: 3000
EOF
}
write_workload "$seed/apps/recovery-proof/service-a.yaml" argocd-recovery-proof service-a v1
write_workload "$seed/apps/recovery-proof/service-b.yaml" argocd-recovery-proof service-b sibling-stable
write_workload "$seed/apps/isolation-proof/workload.yaml" argocd-isolation-proof other-app other-app-stable
git -C "$seed" add apps
git -C "$seed" commit -q -m 'seed recovery fixture'
git -C "$seed" remote add origin "$repo_root/recovery.git"
git -C "$seed" push -q origin main
git --git-dir="$repo_root/recovery.git" update-server-info

docker network create --subnet 172.30.78.0/29 "$fixture_network" >/dev/null
docker run -d --name "$repo_container" --network "$fixture_network" --ip "$repo_ip" \
  -e REPO_USER="$repo_user" -e REPO_PASSWORD="$repo_password" \
  -v "$repo_root:/srv:ro" "$repo_image" sh -c 'apk add --no-cache git git-daemon >/dev/null && exec node -e '\''
const http = require("http"), cp = require("child_process");
const expected = "Basic " + Buffer.from(process.env.REPO_USER + ":" + process.env.REPO_PASSWORD).toString("base64");
http.createServer((req, res) => {
  if (req.headers.authorization !== expected) { res.writeHead(401, {"WWW-Authenticate":"Basic realm=fixture"}); return res.end(); }
  const parsed = new URL(req.url, "http://fixture");
  const child = cp.spawn("/usr/libexec/git-core/git-http-backend", [], {env: {
    ...process.env, GIT_PROJECT_ROOT: "/srv", GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: decodeURIComponent(parsed.pathname), QUERY_STRING: parsed.search.slice(1),
    REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers["content-type"] || "",
    CONTENT_LENGTH: req.headers["content-length"] || "", REMOTE_USER: process.env.REPO_USER
  }});
  const chunks = [];
  child.stdout.on("data", chunk => chunks.push(chunk));
  child.on("close", () => {
    const output = Buffer.concat(chunks), marker = output.indexOf("\r\n\r\n");
    if (marker < 0) { res.writeHead(500); return res.end(); }
    const headers = output.subarray(0, marker).toString().split("\r\n");
    let status = 200;
    for (const line of headers) {
      const split = line.indexOf(":"); if (split < 0) continue;
      const name = line.slice(0, split), value = line.slice(split + 1).trim();
      if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]); else res.setHeader(name, value);
    }
    res.writeHead(status); res.end(output.subarray(marker + 4));
  });
  req.pipe(child.stdin);
}).listen(3000, "0.0.0.0");'\''' >/dev/null

docker volume create "$server_volume" >/dev/null
docker volume create "$config_volume" >/dev/null
docker run -d --privileged --name "$k3s_container" \
  --network "$fixture_network" --ip "$k3s_ip" \
  --hostname idp-argocd-recovery-fixture --tmpfs /run --tmpfs /var/run \
  -v "$server_volume:/var/lib/rancher/k3s" \
  -v "$config_volume:/etc/rancher/k3s" \
  "$k3s_image" server --node-name argocd-recovery-fixture \
  --disable servicelb --write-kubeconfig-mode 644 >/dev/null

attempt=0
until docker exec "$k3s_container" kubectl get node argocd-recovery-fixture \
  -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null |
  grep -qx True; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 120 ] || { echo 'fixture K3s did not become Ready' >&2; exit 1; }
  sleep 1
done

docker exec "$k3s_container" kubectl create namespace argocd >/dev/null
docker exec "$k3s_container" kubectl apply --server-side --force-conflicts -n argocd \
  -f "https://raw.githubusercontent.com/argoproj/argo-cd/$argocd_version/manifests/install.yaml" >/dev/null
docker exec "$k3s_container" kubectl wait --for=condition=Established \
  crd/applications.argoproj.io crd/appprojects.argoproj.io --timeout=180s >/dev/null
docker exec "$k3s_container" kubectl -n argocd rollout status deployment/argocd-repo-server \
  --timeout=360s >/dev/null
docker exec "$k3s_container" kubectl -n argocd rollout status statefulset/argocd-application-controller \
  --timeout=360s >/dev/null

repo_url_b64=$(printf %s "$repo_url" | base64 | tr -d '\n')
repo_user_b64=$(printf %s "$repo_user" | base64 | tr -d '\n')
repo_password_b64=$(printf %s "$repo_password" | base64 | tr -d '\n')
docker exec -i "$k3s_container" kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: argocd-recovery-proof
---
apiVersion: v1
kind: Namespace
metadata:
  name: argocd-isolation-proof
---
apiVersion: v1
kind: Secret
metadata:
  name: recovery-fixture-repository
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repository
type: Opaque
data:
  type: Z2l0
  url: $repo_url_b64
  username: $repo_user_b64
  password: $repo_password_b64
---
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: recovery-proof
  namespace: argocd
spec:
  sourceRepos:
  - $repo_url
  destinations:
  - namespace: argocd-recovery-proof
    server: https://kubernetes.default.svc
  clusterResourceWhitelist: []
  namespaceResourceWhitelist:
  - group: apps
    kind: Deployment
  - group: ""
    kind: Service
  roles:
  - name: reader
    groups: [/project-recovery-proof-readers]
    policies:
    - p, proj:recovery-proof:reader, applications, get, recovery-proof/*, allow
---
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: isolation-proof
  namespace: argocd
spec:
  sourceRepos:
  - $repo_url
  destinations:
  - namespace: argocd-isolation-proof
    server: https://kubernetes.default.svc
  clusterResourceWhitelist: []
  namespaceResourceWhitelist:
  - group: apps
    kind: Deployment
  - group: ""
    kind: Service
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: recovery-proof
  namespace: argocd
spec:
  project: recovery-proof
  source:
    repoURL: $repo_url
    targetRevision: main
    path: apps/recovery-proof
    directory:
      recurse: true
  destination:
    server: https://kubernetes.default.svc
    namespace: argocd-recovery-proof
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: isolation-proof
  namespace: argocd
spec:
  project: isolation-proof
  source:
    repoURL: $repo_url
    targetRevision: main
    path: apps/isolation-proof
    directory:
      recurse: true
  destination:
    server: https://kubernetes.default.svc
    namespace: argocd-isolation-proof
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
EOF

docker exec "$k3s_container" kubectl -n argocd wait application/recovery-proof \
  --for=jsonpath='{.status.sync.status}'=Synced --timeout=300s >/dev/null
docker exec "$k3s_container" kubectl -n argocd wait application/recovery-proof \
  --for=jsonpath='{.status.health.status}'=Healthy --timeout=300s >/dev/null
docker exec "$k3s_container" kubectl -n argocd wait application/isolation-proof \
  --for=jsonpath='{.status.sync.status}'=Synced --timeout=300s >/dev/null
docker exec "$k3s_container" kubectl -n argocd wait application/isolation-proof \
  --for=jsonpath='{.status.health.status}'=Healthy --timeout=300s >/dev/null
docker exec "$k3s_container" kubectl -n argocd-recovery-proof wait deployment --all \
  --for=condition=Available --timeout=300s >/dev/null
docker exec "$k3s_container" kubectl -n argocd-isolation-proof wait deployment --all \
  --for=condition=Available --timeout=300s >/dev/null

http_value() {
  namespace_name=$1 deployment_name=$2 service_name=$3 path=$4
  docker exec "$k3s_container" kubectl -n "$namespace_name" exec \
    deployment/"$deployment_name" -- wget -qO- "http://$service_name:3000$path"
}
[ "$(http_value argocd-recovery-proof service-a service-a /health)" = healthy ]
[ "$(http_value argocd-recovery-proof service-a service-a /version)" = v1 ]
[ "$(http_value argocd-recovery-proof service-b service-b /version)" = sibling-stable ]
[ "$(http_value argocd-isolation-proof other-app other-app /version)" = other-app-stable ]

secret_backup=$workdir/repository-secret.json
docker exec "$k3s_container" kubectl -n argocd get secret recovery-fixture-repository -o json > "$secret_backup"
chmod 600 "$secret_backup"
before_checksum=$(sha256sum "$secret_backup" | awk '{print $1}')
before_data_checksum=$(docker exec "$k3s_container" kubectl -n argocd get secret recovery-fixture-repository \
  -o jsonpath='{.data.type}|{.data.url}|{.data.username}|{.data.password}' | sha256sum | awk '{print $1}')

docker exec "$k3s_container" kubectl -n argocd delete secret recovery-fixture-repository >/dev/null
if docker exec "$k3s_container" kubectl -n argocd get secret recovery-fixture-repository >/dev/null 2>&1; then
  echo 'repository Secret deletion was not observed' >&2
  exit 1
fi
docker exec -i "$k3s_container" kubectl apply -f - < "$secret_backup" >/dev/null
after_data_checksum=$(docker exec "$k3s_container" kubectl -n argocd get secret recovery-fixture-repository \
  -o jsonpath='{.data.type}|{.data.url}|{.data.username}|{.data.password}' | sha256sum | awk '{print $1}')
[ "$after_data_checksum" = "$before_data_checksum" ]

docker exec "$k3s_container" kubectl -n argocd annotate application recovery-proof \
  argocd.argoproj.io/refresh=hard --overwrite >/dev/null
docker exec "$k3s_container" kubectl -n argocd wait application/recovery-proof \
  --for=jsonpath='{.status.sync.status}'=Synced --timeout=300s >/dev/null
docker exec "$k3s_container" kubectl -n argocd wait application/recovery-proof \
  --for=jsonpath='{.status.health.status}'=Healthy --timeout=300s >/dev/null
[ "$(http_value argocd-recovery-proof service-a service-a /version)" = v1 ]

project_scope=$(docker exec "$k3s_container" kubectl -n argocd get appproject recovery-proof \
  -o jsonpath='{.spec.sourceRepos[0]}|{.spec.destinations[0].namespace}|{.spec.namespaceResourceWhitelist[0].kind}|{.spec.namespaceResourceWhitelist[1].kind}')
[ "$project_scope" = "$repo_url|argocd-recovery-proof|Deployment|Service" ]
application_scope=$(docker exec "$k3s_container" kubectl -n argocd get application recovery-proof \
  -o jsonpath='{.spec.project}|{.spec.source.repoURL}|{.spec.destination.namespace}')
[ "$application_scope" = "recovery-proof|$repo_url|argocd-recovery-proof" ]

baseline_revision=$(docker exec "$k3s_container" kubectl -n argocd get application recovery-proof \
  -o jsonpath='{.status.sync.revision}')
[ "$baseline_revision" = "$(git -C "$seed" rev-parse HEAD)" ]
service_a_uid=$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a \
  -o jsonpath='{.metadata.uid}')
service_a_generation_before=$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a \
  -o jsonpath='{.metadata.generation}')
service_a_pod_before=$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get pod -l app=service-a \
  -o jsonpath='{.items[0].metadata.uid}')
sibling_before=$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-b \
  -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.spec.template.spec.containers[0].image}|{.spec.template.spec.containers[0].env[0].value}|{.status.availableReplicas}')
sibling_pod_before=$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get pod -l app=service-b \
  -o jsonpath='{.items[0].metadata.uid}')
other_app_before=$(docker exec "$k3s_container" kubectl -n argocd-isolation-proof get deployment other-app \
  -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.spec.template.spec.containers[0].image}|{.spec.template.spec.containers[0].env[0].value}|{.status.availableReplicas}')
other_app_pod_before=$(docker exec "$k3s_container" kubectl -n argocd-isolation-proof get pod -l app=other-app \
  -o jsonpath='{.items[0].metadata.uid}')

sed -i 's/value: v1/value: v2/' "$seed/apps/recovery-proof/service-a.yaml"
git -C "$seed" add apps/recovery-proof/service-a.yaml
git -C "$seed" commit -q -m 'update only recovery service-a to v2'
forward_revision=$(git -C "$seed" rev-parse HEAD)
git -C "$seed" push -q origin main
docker exec "$k3s_container" kubectl -n argocd annotate application recovery-proof isolation-proof \
  argocd.argoproj.io/refresh=hard --overwrite >/dev/null
attempt=0
until [ "$(docker exec "$k3s_container" kubectl -n argocd get application recovery-proof -o jsonpath='{.status.sync.revision}' 2>/dev/null || true)" = "$forward_revision" ] &&
  [ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a -o jsonpath='{.spec.template.spec.containers[0].env[0].value}' 2>/dev/null || true)" = v2 ] &&
  [ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a -o jsonpath='{.status.availableReplicas}' 2>/dev/null || true)" = 1 ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 180 ] || { echo 'forward Git revision did not auto-sync' >&2; exit 1; }
  sleep 1
done
docker exec "$k3s_container" kubectl -n argocd-recovery-proof rollout status \
  deployment/service-a --timeout=180s >/dev/null
attempt=0
until [ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get pod \
  -l app=service-a -o jsonpath='{.items[*].metadata.uid}' | wc -w)" -eq 1 ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 60 ] || { echo 'old service-a Pod did not terminate after rollout' >&2; exit 1; }
  sleep 1
done
[ "$(docker exec "$k3s_container" kubectl -n argocd get application recovery-proof -o jsonpath='{.status.sync.status}|{.status.health.status}')" = 'Synced|Healthy' ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a -o jsonpath='{.metadata.uid}')" = "$service_a_uid" ]
service_a_generation_forward=$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a -o jsonpath='{.metadata.generation}')
[ "$service_a_generation_forward" -gt "$service_a_generation_before" ]
service_a_pod_forward=$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get pod -l app=service-a \
  -o jsonpath='{.items[0].metadata.uid}')
[ "$service_a_pod_forward" != "$service_a_pod_before" ]
[ "$(http_value argocd-recovery-proof service-a service-a /health)" = healthy ]
[ "$(http_value argocd-recovery-proof service-a service-a /version)" = v2 ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-b -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.spec.template.spec.containers[0].image}|{.spec.template.spec.containers[0].env[0].value}|{.status.availableReplicas}')" = "$sibling_before" ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get pod -l app=service-b -o jsonpath='{.items[0].metadata.uid}')" = "$sibling_pod_before" ]
[ "$(http_value argocd-recovery-proof service-b service-b /health)" = healthy ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-isolation-proof get deployment other-app -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.spec.template.spec.containers[0].image}|{.spec.template.spec.containers[0].env[0].value}|{.status.availableReplicas}')" = "$other_app_before" ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-isolation-proof get pod -l app=other-app -o jsonpath='{.items[0].metadata.uid}')" = "$other_app_pod_before" ]
[ "$(http_value argocd-isolation-proof other-app other-app /health)" = healthy ]

git -C "$seed" revert --no-edit "$forward_revision" >/dev/null
rollback_revision=$(git -C "$seed" rev-parse HEAD)
git -C "$seed" push -q origin main
docker exec "$k3s_container" kubectl -n argocd annotate application recovery-proof isolation-proof \
  argocd.argoproj.io/refresh=hard --overwrite >/dev/null
attempt=0
until [ "$(docker exec "$k3s_container" kubectl -n argocd get application recovery-proof -o jsonpath='{.status.sync.revision}' 2>/dev/null || true)" = "$rollback_revision" ] &&
  [ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a -o jsonpath='{.spec.template.spec.containers[0].env[0].value}' 2>/dev/null || true)" = v1 ] &&
  [ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a -o jsonpath='{.status.availableReplicas}' 2>/dev/null || true)" = 1 ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 180 ] || { echo 'Git revert revision did not auto-sync' >&2; exit 1; }
  sleep 1
done
docker exec "$k3s_container" kubectl -n argocd-recovery-proof rollout status \
  deployment/service-a --timeout=180s >/dev/null
attempt=0
until [ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get pod \
  -l app=service-a -o jsonpath='{.items[*].metadata.uid}' | wc -w)" -eq 1 ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 60 ] || { echo 'old service-a Pod did not terminate after rollback' >&2; exit 1; }
  sleep 1
done
[ "$(docker exec "$k3s_container" kubectl -n argocd get application recovery-proof -o jsonpath='{.status.sync.status}|{.status.health.status}')" = 'Synced|Healthy' ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-a -o jsonpath='{.metadata.uid}')" = "$service_a_uid" ]
service_a_pod_rollback=$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get pod -l app=service-a \
  -o jsonpath='{.items[0].metadata.uid}')
[ "$service_a_pod_rollback" != "$service_a_pod_forward" ]
[ "$(http_value argocd-recovery-proof service-a service-a /health)" = healthy ]
[ "$(http_value argocd-recovery-proof service-a service-a /version)" = v1 ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get deployment service-b -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.spec.template.spec.containers[0].image}|{.spec.template.spec.containers[0].env[0].value}|{.status.availableReplicas}')" = "$sibling_before" ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-recovery-proof get pod -l app=service-b -o jsonpath='{.items[0].metadata.uid}')" = "$sibling_pod_before" ]
[ "$(http_value argocd-recovery-proof service-b service-b /version)" = sibling-stable ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-isolation-proof get deployment other-app -o jsonpath='{.metadata.uid}|{.metadata.generation}|{.spec.template.spec.containers[0].image}|{.spec.template.spec.containers[0].env[0].value}|{.status.availableReplicas}')" = "$other_app_before" ]
[ "$(docker exec "$k3s_container" kubectl -n argocd-isolation-proof get pod -l app=other-app -o jsonpath='{.items[0].metadata.uid}')" = "$other_app_pod_before" ]
[ "$(http_value argocd-isolation-proof other-app other-app /version)" = other-app-stable ]

printf 'Argo recovery and HTTP workload rollback: PASS backup_sha=%s data_sha=%s baseline=%s forward=%s rollback=%s version=v1 health=healthy target_pods=%s,%s,%s sibling=unchanged other_app=unchanged project_scope=restricted\n' \
  "$before_checksum" "$before_data_checksum" "$baseline_revision" "$forward_revision" "$rollback_revision" \
  "$service_a_pod_before" "$service_a_pod_forward" "$service_a_pod_rollback"
