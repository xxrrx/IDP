#!/bin/sh
set -eu

cd "$(dirname "$0")/../.."
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT
export METRICS_MOCK_LOG="$test_dir/calls.log"
export METRICS_MOCK_APPLY="$test_dir/apply.yaml"
export METRICS_SECRETS_DIR="$test_dir/secrets"
: > "$METRICS_MOCK_LOG"
: > "$METRICS_MOCK_APPLY"
PATH="$PWD/k3s/tests/fixtures/metrics-reader-bin:$PATH" \
  sh k3s/provision-microservice-metrics-reader.sh

targets="$METRICS_SECRETS_DIR/microservice-metrics-targets/microservice-metrics-targets.json"
jq -e '
  length == 1 and
  .[0].targets == ["k3s:6443"] and
  .[0].labels.namespace == "demo-orders" and
  .[0].labels.app == "orders" and
  .[0].labels.service == "api" and
  .[0].labels.portal_scope == "validated-demo-service" and
  .[0].labels.__metrics_path__ == "/api/v1/namespaces/demo-orders/services/http:orders-api:metrics/proxy/metrics"
' "$targets" >/dev/null
[ "$(cat "$METRICS_SECRETS_DIR/microservice-metrics-reader-token")" = fixture-token ]

grep -Fq 'get rolebindings -A -l portal.internal/metrics-reader=true' "$METRICS_MOCK_LOG"
grep -Fq -- '-n demo-stale delete rolebinding microservice-metrics-reader' "$METRICS_MOCK_LOG"
grep -Fq 'resourceNames: [' "$METRICS_MOCK_APPLY"
grep -Fq '"http:orders-api:metrics"' "$METRICS_MOCK_APPLY"
grep -Fq 'portal.internal/metrics-reader: "true"' "$METRICS_MOCK_APPLY"
! grep -Fq 'orders-wrong-port:metrics' "$METRICS_MOCK_APPLY"
! grep -Fq 'foreign-api:metrics' "$METRICS_MOCK_APPLY"
! grep -Fq 'demo-mismatch get services' "$METRICS_MOCK_LOG"
! grep -Fq -- '-n argocd apply' "$METRICS_MOCK_LOG"

# A later lifecycle run with no accepted Services replaces the target set with
# an empty array and revokes the previously managed namespace grant.
METRICS_FIXTURE_MODE=empty \
PATH="$PWD/k3s/tests/fixtures/metrics-reader-bin:$PATH" \
  sh k3s/provision-microservice-metrics-reader.sh
jq -e 'length == 0' "$targets" >/dev/null
grep -Fq -- '-n demo-orders delete rolebinding microservice-metrics-reader' "$METRICS_MOCK_LOG"

printf '%s\n' 'metrics reader provisioner fixture: PASS'
