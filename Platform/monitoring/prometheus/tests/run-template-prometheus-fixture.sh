#!/bin/sh
set -eu

cd "$(dirname "$0")/../../.."
network=idp-metrics-fixture-net
app_container=idp-metrics-fixture-app
prometheus_container=idp-metrics-fixture-prometheus
ollama_proxy=idp-metrics-fixture-ollama-proxy
image=idp-metrics-template-fixture:local
run_ollama=${AI_OPS_RUN_OLLAMA:-0}

cleanup() {
  docker rm -f "$ollama_proxy" "$prometheus_container" "$app_container" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$network" >/dev/null
docker build -q -t "$image" \
  backstage/examples/templates/microservice/skeleton/nodejs >/dev/null
docker run -d --name "$app_container" --network "$network" \
  --network-alias template-metrics -p 127.0.0.1:18080:8080 \
  -e APP_NAME=fixture-app -e SERVICE_NAME=api \
  -e APP_ENVIRONMENT=development -e APP_VERSION=fixture-sha \
  "$image" >/dev/null
docker run -d --name "$prometheus_container" --network "$network" \
  -p 127.0.0.1:19090:9090 \
  -v "$PWD/monitoring/prometheus/tests/prometheus.template-fixture.yml:/etc/prometheus/prometheus.yml:ro" \
  prom/prometheus:v3.5.0 >/dev/null
if [ "$run_ollama" = 1 ]; then
  docker create --name "$ollama_proxy" --network "$network" \
    -p 127.0.0.1:11435:11435 \
    -v "$PWD/monitoring/prometheus/tests/nginx.ollama-fixture.conf:/etc/nginx/nginx.conf:ro" \
    nginx:alpine >/dev/null
  docker network connect doan-idp_platform "$ollama_proxy"
  docker start "$ollama_proxy" >/dev/null
fi

attempt=0
until curl -fsS http://127.0.0.1:18080/health >/dev/null 2>&1 &&
  [ "$(curl -fsS -G --data-urlencode 'query=up{job="template-metrics-fixture"}' http://127.0.0.1:19090/api/v1/query 2>/dev/null | jq -r '.data.result[0].value[1] // "0"')" = 1 ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 30 ] || { echo 'fixture did not become ready' >&2; exit 1; }
  sleep 1
done

# Generate non-health traffic after the first scrape so increase/rate have a
# real counter transition. The template intentionally exposes a zero 500 series.
curl -fsS http://127.0.0.1:18080/ >/dev/null
curl -fsS http://127.0.0.1:18080/ >/dev/null
curl -sS -o /dev/null http://127.0.0.1:18080/not-found
sleep 2
# The 200/404 series are created lazily, so establish their first scrape before
# generating the counter transition evaluated by increase/rate.
curl -fsS http://127.0.0.1:18080/ >/dev/null
curl -sS -o /dev/null http://127.0.0.1:18080/not-found
sleep 2

labels='app="fixture-app",service="api",environment="development"'
requests=$(curl -fsS -G --data-urlencode "query=sum(increase(http_requests_total{$labels}[30s]))" http://127.0.0.1:19090/api/v1/query | jq -r '.data.result[0].value[1] // empty')
errors=$(curl -fsS -G --data-urlencode "query=sum(increase(http_requests_total{$labels,status=~\"5..\"}[30s]))" http://127.0.0.1:19090/api/v1/query | jq -r '.data.result[0].value[1] // empty')
latency=$(curl -fsS -G --data-urlencode "query=histogram_quantile(0.95,sum by(le)(rate(http_request_duration_seconds_bucket{$labels}[30s])))" http://127.0.0.1:19090/api/v1/query | jq -r '.data.result[0].value[1] // empty')
missing=$(curl -fsS -G --data-urlencode 'query=sum(increase(http_requests_total{app="fixture-app",service="missing",environment="development"}[30s]))' http://127.0.0.1:19090/api/v1/query | jq -r '.data.result | length')

printf 'requests=%s errors=%s latency_p95=%s missing_series=%s\n' \
  "$requests" "$errors" "$latency" "$missing"
awk -v value="$requests" 'BEGIN { exit !(value + 0 > 0) }'
awk -v value="$errors" 'BEGIN { exit !(value + 0 == 0) }'
awk -v value="$latency" 'BEGIN { exit !(value + 0 > 0) }'
[ "$missing" -eq 0 ]

AI_OPS_PROMETHEUS_TEST_URL=http://127.0.0.1:19090 CI=true \
  yarn --cwd backstage test aiOps.prometheus.integration.test.ts \
  --watch=false --runInBand
AI_OPS_PROMETHEUS_TEST_URL=http://127.0.0.1:19090 \
AI_OPS_PIPELINE_CASE=healthy CI=true \
  yarn --cwd backstage test aiOps.pipeline.integration.test.ts \
  --watch=false --runInBand
AI_OPS_PROMETHEUS_TEST_URL=http://127.0.0.1:19090 \
AI_OPS_PIPELINE_CASE=missing CI=true \
  yarn --cwd backstage test aiOps.pipeline.integration.test.ts \
  --watch=false --runInBand
if [ "$run_ollama" = 1 ]; then
  AI_OPS_PROMETHEUS_TEST_URL=http://127.0.0.1:19090 \
  AI_OPS_OLLAMA_TEST_URL=http://localhost:11435 \
  AI_OPS_PIPELINE_CASE=healthy CI=true \
    yarn --cwd backstage test aiOps.ollama.integration.test.ts \
    --watch=false --runInBand
  AI_OPS_PROMETHEUS_TEST_URL=http://127.0.0.1:19090 \
  AI_OPS_OLLAMA_TEST_URL=http://localhost:11435 \
  AI_OPS_PIPELINE_CASE=missing CI=true \
    yarn --cwd backstage test aiOps.ollama.integration.test.ts \
    --watch=false --runInBand
fi
