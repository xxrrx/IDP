#!/bin/sh
set -eu

# Idempotently prepare one shared-GitOps microservice app. The caller supplies
# the repository password through the environment; this script never prints it.
: "${APP_NAME:?APP_NAME is required}"
: "${GITOPS_REPO_URL:?GITOPS_REPO_URL is required}"
: "${GITOPS_REPO_USERNAME:?GITOPS_REPO_USERNAME is required}"
: "${GITOPS_REPO_PASSWORD:?GITOPS_REPO_PASSWORD is required}"
: "${EXPECTED_GITOPS_REPO_URL:?EXPECTED_GITOPS_REPO_URL is required}"
: "${GITOPS_REPO_SLUG:?GITOPS_REPO_SLUG is required}"
: "${DOCKERHUB_ACCOUNT:?DOCKERHUB_ACCOUNT is required}"
: "${ARGO_REPO_SSH_PRIVATE_KEY_FILE:?ARGO_REPO_SSH_PRIVATE_KEY_FILE is required}"
[ -r "$ARGO_REPO_SSH_PRIVATE_KEY_FILE" ] || { echo "Argo repository key is not readable" >&2; exit 2; }

printf %s "$APP_NAME" | grep -Eq '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' || {
  echo "APP_NAME must match the template DNS name contract" >&2; exit 2;
}
[ "${#APP_NAME}" -le 40 ] || { echo "APP_NAME exceeds 40 characters" >&2; exit 2; }
[ "$GITOPS_REPO_URL" = "$EXPECTED_GITOPS_REPO_URL" ] || {
  echo "repository does not match the configured shared GitOps repository" >&2; exit 2;
}
printf %s "$DOCKERHUB_ACCOUNT" | grep -Eq '^[a-z0-9][a-z0-9_-]*$' || {
  echo "DOCKERHUB_ACCOUNT is invalid" >&2; exit 2;
}

KUBECTL=${KUBECTL:-kubectl}
KUBECONFIG_PATH=${KUBECONFIG_PATH:-/etc/rancher/k3s/k3s.yaml}
KUBE_SERVER=${KUBE_SERVER:-https://k3s:6443}
PROVISION_MICROSERVICE_METRICS=${PROVISION_MICROSERVICE_METRICS:-false}
case "$PROVISION_MICROSERVICE_METRICS" in
  true|false|'') ;;
  *)
    echo 'PROVISION_MICROSERVICE_METRICS must be true or false' >&2
    exit 2
    ;;
esac
NAMESPACE="demo-$APP_NAME"
# Vault endpoint as seen from pods (Service created by bootstrap-external-secrets.sh).
VAULT_RUNTIME_ADDR=${VAULT_RUNTIME_ADDR:-http://vault.external-secrets.svc:8200}
PROJECT="$APP_NAME"
REPO_SECRET=shared-platform-gitops

k() {
  "$KUBECTL" --kubeconfig "$KUBECONFIG_PATH" --server "$KUBE_SERVER" "$@"
}

assert_existing_ownership() {
  if k -n argocd get appproject "$PROJECT" >/dev/null 2>&1; then
    actual=$(k -n argocd get appproject "$PROJECT" -o jsonpath='{.spec.sourceRepos[0]}|{.spec.destinations[0].namespace}|{.spec.destinations[0].server}')
    expected="$GITOPS_REPO_URL|$NAMESPACE|https://kubernetes.default.svc"
    recorded=$(k -n argocd get appproject "$PROJECT" -o jsonpath='{.metadata.annotations.portal\.internal/ownership-hash}')
    { [ "$actual" = "$expected" ] && [ "$recorded" = "$ownership_hash" ]; } || {
      echo "AppProject collision: existing source or destination is not owned by this app" >&2; exit 4;
    }
  fi
  if k -n argocd get application "$APP_NAME" >/dev/null 2>&1; then
    actual=$(k -n argocd get application "$APP_NAME" -o jsonpath='{.spec.project}|{.spec.source.repoURL}|{.spec.source.targetRevision}|{.spec.source.path}|{.spec.destination.namespace}|{.spec.destination.server}')
    expected="$PROJECT|$GITOPS_REPO_URL|main|apps/$APP_NAME|$NAMESPACE|https://kubernetes.default.svc"
    recorded=$(k -n argocd get application "$APP_NAME" -o jsonpath='{.metadata.annotations.portal\.internal/ownership-hash}')
    { [ "$actual" = "$expected" ] && [ "$recorded" = "$ownership_hash" ]; } || {
      echo "Application collision: existing source, path, project or destination is not owned by this app" >&2; exit 4;
    }
  fi
}

# Never create the Application while a bootstrap placeholder remains. This is
# an explicit gate, not a substitute for checking that the registry has images.
umask 077
workdir=$(mktemp -d)
rendered="$workdir/rendered"
netrc_file="$workdir/netrc"
trap 'rm -rf "$workdir"' EXIT
repo_api=$GITOPS_REPO_SLUG
printf %s "$repo_api" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || {
  echo "GITOPS_REPO_SLUG is invalid" >&2; exit 2;
}
[ "$GITOPS_REPO_URL" = "git@github.com:$GITOPS_REPO_SLUG.git" ] || {
  echo "SSH repository URL and GitHub repository slug disagree" >&2; exit 2;
}
printf 'machine api.github.com\nlogin %s\npassword %s\n' \
  "$GITOPS_REPO_USERNAME" "$GITOPS_REPO_PASSWORD" > "$netrc_file"
curl -fsS --netrc-file "$netrc_file" -H 'Accept: application/vnd.github.raw+json' \
  "https://api.github.com/repos/$repo_api/git/trees/main?recursive=1" > "$rendered"
grep -q '"path": "apps/'"$APP_NAME"'/kustomization.yaml"' "$rendered" || {
  echo "GitOps path apps/$APP_NAME does not exist on main" >&2; exit 3;
}
# K04 updates every Deployment away from :bootstrap before this script runs.
# Check all deployment files through the content API without logging content.
deployment_paths=$(sed -n 's/.*"path": "\(apps\/'"$APP_NAME"'\/services\/[^" ]*\/deployment.yaml\)".*/\1/p' "$rendered")
[ -n "$deployment_paths" ] || { echo "GitOps app has no Deployment files" >&2; exit 3; }
for path in $deployment_paths; do
  service=${path#"apps/$APP_NAME/services/"}
  service=${service%/deployment.yaml}
  printf %s "$service" | grep -Eq '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' || {
    echo "Deployment service path is invalid" >&2; exit 3;
  }
  deployment_file="$workdir/deployment-$service.yaml"
  curl -fsS --netrc-file "$netrc_file" -H 'Accept: application/vnd.github.raw+json' \
    "https://api.github.com/repos/$repo_api/contents/$path?ref=main" > "$deployment_file"
  image_lines=$(sed -n 's/^[[:space:]]*image:[[:space:]]*\([^[:space:]]*\)$/\1/p' "$deployment_file")
  [ "$(printf '%s\n' "$image_lines" | sed '/^$/d' | wc -l)" -eq 1 ] || {
    echo "Deployment $service must contain exactly one image" >&2; exit 3;
  }
  expected_prefix="docker.io/$DOCKERHUB_ACCOUNT/$APP_NAME-$service:"
  printf %s "$image_lines" | grep -Eq "^${expected_prefix}[0-9a-f]{40}$" || {
    echo "Deployment $service image must use the fixed account, app-service repository and 40-hex source SHA" >&2; exit 3;
  }
  tag=${image_lines##*:}
  curl -fsS -o /dev/null \
    "https://hub.docker.com/v2/repositories/$DOCKERHUB_ACCOUNT/$APP_NAME-$service/tags/$tag"
done
ownership_file="$workdir/ownership.json"
curl -fsS --netrc-file "$netrc_file" -H 'Accept: application/vnd.github.raw+json' \
  "https://api.github.com/repos/$repo_api/contents/apps/$APP_NAME/.portal-ownership.json?ref=main" > "$ownership_file"
ownership_hash=$(sha256sum "$ownership_file" | awk '{print $1}')

assert_existing_ownership

k create namespace "$NAMESPACE" --dry-run=client -o yaml | k apply -f -
k label namespace "$NAMESPACE" app.kubernetes.io/part-of="$APP_NAME" --overwrite

# If the Backstage observer has been installed, grant read-only access only to
# this app namespace. The Role and ServiceAccount are provisioned separately.
if k -n backstage-observer get serviceaccount backstage-reader >/dev/null 2>&1; then
  k apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: backstage-demo-observer
  namespace: $NAMESPACE
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: backstage-demo-observer
subjects:
  - kind: ServiceAccount
    name: backstage-reader
    namespace: backstage-observer
EOF
fi

if k -n backstage-observer get serviceaccount backstage-runtime-restarter >/dev/null 2>&1; then
  k apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: backstage-runtime-restarter
  namespace: $NAMESPACE
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: backstage-runtime-restarter
subjects:
  - kind: ServiceAccount
    name: backstage-runtime-restarter
    namespace: backstage-observer
EOF
fi

if k -n platform-monitoring get serviceaccount microservice-log-reader >/dev/null 2>&1; then
  k apply -f - <<EOF
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: microservice-pod-log-reader
  namespace: $NAMESPACE
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: microservice-pod-log-reader
subjects:
  - kind: ServiceAccount
    name: microservice-log-reader
    namespace: platform-monitoring
EOF
fi

k apply -f - <<EOF
apiVersion: v1
kind: ResourceQuota
metadata:
  name: app-budget
  namespace: $NAMESPACE
spec:
  hard:
    requests.cpu: "1"
    requests.memory: 1Gi
    limits.cpu: "2"
    limits.memory: 2Gi
    pods: "10"
    services: "10"
---
apiVersion: v1
kind: LimitRange
metadata:
  name: container-defaults
  namespace: $NAMESPACE
spec:
  limits:
    - type: Container
      defaultRequest:
        cpu: 50m
        memory: 64Mi
      default:
        cpu: 500m
        memory: 256Mi
EOF

# Runtime variables: a platform-owned SecretStore that authenticates to Vault
# as this namespace's runtime-secrets-reader. Vault policy runtime-micro-read
# limits it to kv/apps/micro/$NAMESPACE/*. App GitOps may only add
# ExternalSecrets (see AppProject whitelist), never stores or accounts.
if k get crd secretstores.external-secrets.io >/dev/null 2>&1; then
  k apply -f - <<EOF
apiVersion: v1
kind: ServiceAccount
metadata:
  name: runtime-secrets-reader
  namespace: $NAMESPACE
automountServiceAccountToken: false
---
apiVersion: external-secrets.io/v1
kind: SecretStore
metadata:
  name: vault-runtime
  namespace: $NAMESPACE
spec:
  provider:
    vault:
      server: $VAULT_RUNTIME_ADDR
      path: kv
      version: v2
      auth:
        kubernetes:
          mountPath: kubernetes
          role: micro-runtime
          serviceAccountRef:
            name: runtime-secrets-reader
            audiences: [vault]
EOF
else
  echo 'External Secrets Operator is not installed; runtime variables are disabled for this app' >&2
fi

# One credential is shared by Applications reading the one GitOps repository.
repo_url_b64=$(printf %s "$GITOPS_REPO_URL" | base64 | tr -d '\n')
repo_key_b64=$(base64 < "$ARGO_REPO_SSH_PRIVATE_KEY_FILE" | tr -d '\n')
k apply -f - <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: $REPO_SECRET
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repository
type: Opaque
data:
  type: Z2l0
  url: $repo_url_b64
  sshPrivateKey: $repo_key_b64
EOF

k apply -f - <<EOF
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: $PROJECT
  namespace: argocd
  annotations:
    portal.internal/ownership-hash: $ownership_hash
spec:
  description: Isolated delivery boundary for $APP_NAME
  sourceRepos:
    - $GITOPS_REPO_URL
  destinations:
    - namespace: $NAMESPACE
      server: https://kubernetes.default.svc
  clusterResourceWhitelist: []
  namespaceResourceWhitelist:
    - group: apps
      kind: Deployment
    - group: ""
      kind: Service
    - group: networking.k8s.io
      kind: Ingress
    - group: traefik.io
      kind: Middleware
    - group: external-secrets.io
      kind: ExternalSecret
  roles:
    - name: reader
      description: Read only access for this application
      groups:
        - /project-$APP_NAME-readers
      policies:
        - p, proj:$PROJECT:reader, applications, get, $PROJECT/*, allow
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: $APP_NAME
  namespace: argocd
  annotations:
    portal.internal/ownership-hash: $ownership_hash
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  project: $PROJECT
  source:
    repoURL: $GITOPS_REPO_URL
    targetRevision: main
    path: apps/$APP_NAME
  destination:
    server: https://kubernetes.default.svc
    namespace: $NAMESPACE
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=false
      - PruneLast=true
EOF

k -n argocd wait application/$APP_NAME --for=jsonpath='{.status.sync.status}'=Synced --timeout=5m
k -n argocd wait application/$APP_NAME --for=jsonpath='{.status.health.status}'=Healthy --timeout=5m
k -n "$NAMESPACE" wait deployment --all --for=condition=Available --timeout=5m

# Monitoring provisioning remains an operator privilege. Backstage receives no
# kubeconfig or cluster-wide discovery permission. The global provisioner
# validates every namespace/Service and rebuilds exact services/proxy grants,
# including revoking stale managed grants. Monitoring is optional delivery
# metadata and must not turn an otherwise healthy app bootstrap into a failure.
case "$PROVISION_MICROSERVICE_METRICS" in
  true)
    script_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
    if ! sh "$script_dir/provision-microservice-metrics-reader.sh"; then
      echo 'warning: app is healthy, but optional metrics target provisioning failed; rerun the operator provisioner' >&2
    fi
    ;;
  false|'') ;;
esac
