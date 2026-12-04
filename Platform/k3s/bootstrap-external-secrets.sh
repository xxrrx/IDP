#!/bin/sh
set -eu

# Run from any directory on the platform host. Installs the pinned External
# Secrets Operator into K3s and publishes Vault inside the cluster as
# vault.external-secrets.svc:8200 (pods cannot use Docker DNS, so the Service
# points at Vault's fixed platform address VAULT_PLATFORM_IP).
cd "$(dirname "$0")/.."
ESO_CHART_VERSION=${ESO_CHART_VERSION:-2.15.0}
ESO_NAMESPACE=external-secrets
VAULT_PLATFORM_IP=${VAULT_PLATFORM_IP:-$(sed -n 's/^VAULT_PLATFORM_IP=//p' .env 2>/dev/null)}
VAULT_PLATFORM_IP=${VAULT_PLATFORM_IP:-172.31.0.200}
printf %s "$VAULT_PLATFORM_IP" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' ||
  { echo 'VAULT_PLATFORM_IP is invalid' >&2; exit 2; }

k3s_id=$(docker compose ps -q k3s)
[ -n "$k3s_id" ] || { echo 'K3s is not running' >&2; exit 2; }
network=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$k3s_id")
config_volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/rancher/k3s"}}{{.Name}}{{end}}{{end}}' "$k3s_id")
[ -n "$config_volume" ] || { echo 'K3s config volume not found' >&2; exit 2; }

k() { docker compose exec -T k3s kubectl "$@"; }

docker run --rm --network "$network" -v "$config_volume:/etc/rancher/k3s:ro" \
  --entrypoint sh alpine/k8s:1.37.1 -c "
    set -eu
    helm repo add external-secrets https://charts.external-secrets.io >/dev/null
    helm upgrade --install external-secrets external-secrets/external-secrets \
      --kubeconfig /etc/rancher/k3s/k3s.yaml --kube-apiserver https://k3s:6443 \
      --namespace $ESO_NAMESPACE --create-namespace \
      --version $ESO_CHART_VERSION --set installCRDs=true \
      --wait --timeout 5m"

for deployment in external-secrets external-secrets-webhook external-secrets-cert-controller; do
  k -n "$ESO_NAMESPACE" rollout status "deploy/$deployment" --timeout=180s
done

k apply -f - <<EOF
apiVersion: v1
kind: Service
metadata:
  name: vault
  namespace: $ESO_NAMESPACE
spec:
  ports:
    - name: http
      port: 8200
      targetPort: 8200
      protocol: TCP
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: vault-platform
  namespace: $ESO_NAMESPACE
  labels:
    kubernetes.io/service-name: vault
addressType: IPv4
ports:
  - name: http
    port: 8200
    protocol: TCP
endpoints:
  - addresses: ["$VAULT_PLATFORM_IP"]
EOF

k get crd secretstores.external-secrets.io externalsecrets.external-secrets.io >/dev/null
echo "External Secrets Operator $ESO_CHART_VERSION is ready; Vault is vault.$ESO_NAMESPACE.svc:8200 -> $VAULT_PLATFORM_IP."
