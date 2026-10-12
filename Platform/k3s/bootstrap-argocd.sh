#!/bin/sh
set -eu

kubeconfig=/etc/rancher/k3s/k3s.yaml
attempt=0
until kubectl --kubeconfig "$kubeconfig" --server https://k3s:6443 get nodes >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 100 ]; then
    echo "K3s did not become ready within 5 minutes" >&2
    exit 1
  fi
  sleep 3
done

kubectl --kubeconfig "$kubeconfig" --server https://k3s:6443 create namespace argocd \
  --dry-run=client -o yaml | kubectl --kubeconfig "$kubeconfig" --server https://k3s:6443 apply -f -
kubectl --kubeconfig "$kubeconfig" --server https://k3s:6443 apply --server-side --force-conflicts -n argocd \
  -f "https://raw.githubusercontent.com/argoproj/argo-cd/${ARGOCD_VERSION}/manifests/install.yaml"
kubectl --kubeconfig "$kubeconfig" --server https://k3s:6443 wait \
  --for=condition=Established crd/appprojects.argoproj.io --timeout=2m
kubectl --kubeconfig "$kubeconfig" --server https://k3s:6443 apply -f /bootstrap/argocd-project.yaml
kubectl --kubeconfig "$kubeconfig" --server https://k3s:6443 patch service argocd-server -n argocd \
  --type merge -p '{"spec":{"type":"NodePort","ports":[{"name":"http","port":80,"protocol":"TCP","targetPort":8080,"nodePort":30080},{"name":"https","port":443,"protocol":"TCP","targetPort":8080,"nodePort":30443}]}}'
kubectl --kubeconfig "$kubeconfig" --server https://k3s:6443 wait pod --all -n argocd \
  --for=condition=Ready --timeout=5m
