#!/bin/sh
set -eu

cd "$(dirname "$0")/../../.."
network=idp-incidents-fixture-net
app_container=idp-incidents-fixture-app
prometheus_container=idp-incidents-fixture-prometheus
ollama_proxy=idp-incidents-fixture-ollama-proxy
prometheus_url=http://127.0.0.1:19091
labels='app="incident-fixture",service="api",environment="development"'
window=6s
run_ollama=${AI_OPS_RUN_OLLAMA:-0}

cleanup() {
  docker rm -f "$ollama_proxy" "$prometheus_container" "$app_container" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT

query() {
  curl -fsS -G --data-urlencode "query=$1" "$prometheus_url/api/v1/query" |
    jq -r '.data.result[0].value[1] // empty'
}

app_request() {
  docker exec "$app_container" node -e \
    "fetch('http://127.0.0.1:8080$1').then(response => response.text())"
}

snapshot() {
  phase=$1
  phase_requests=$(query "sum(increase(http_requests_total{$labels}[$window]))")
  phase_errors=$(query "sum(increase(http_requests_total{$labels,status=~\"5..\"}[$window]))")
  phase_latency=$(query "histogram_quantile(0.95,sum by(le)(rate(http_request_duration_seconds_bucket{$labels}[$window])))")
  printf '%s requests=%s errors=%s latency_p95=%s\n' \
    "$phase" "$phase_requests" "$phase_errors" "$phase_latency"
}

docker network create "$network" >/dev/null
docker run -d --name "$app_container" --network "$network" \
  --network-alias template-metrics \
  -v "$PWD/monitoring/prometheus/tests/seeded-incident-app.mjs:/app.mjs:ro" \
  node:22-alpine node /app.mjs >/dev/null
docker run -d --name "$prometheus_container" --network "$network" \
  -p 127.0.0.1:19091:9090 \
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
until app_request /health >/dev/null 2>&1 &&
  [ "$(query 'up{job="template-metrics-fixture"}' 2>/dev/null)" = 1 ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 30 ] || { echo 'incident fixture did not become ready' >&2; exit 1; }
  sleep 1
done

# Baseline: establish the series, then create a measurable healthy transition.
app_request / >/dev/null
sleep 2
app_request / >/dev/null
sleep 2
snapshot baseline
baseline_errors=$phase_errors
baseline_latency=$phase_latency
awk -v value="$baseline_errors" 'BEGIN { exit !(value + 0 == 0) }'

# Error incident: exact 500 counter transition within the bounded window.
app_request /fixture/error >/dev/null
sleep 2
snapshot error
error_errors=$phase_errors
awk -v value="$error_errors" 'BEGIN { exit !(value + 0 > 0) }'
AI_OPS_PROMETHEUS_TEST_URL="$prometheus_url" AI_OPS_PIPELINE_CASE=error CI=true \
  yarn --cwd backstage test aiOps.pipeline.integration.test.ts \
  --watch=false --runInBand
if [ "$run_ollama" = 1 ]; then
  AI_OPS_PROMETHEUS_TEST_URL="$prometheus_url" \
  AI_OPS_OLLAMA_TEST_URL=http://localhost:11435 \
  AI_OPS_PIPELINE_CASE=error CI=true \
    yarn --cwd backstage test aiOps.ollama.integration.test.ts \
    --watch=false --runInBand
fi

# Let the error leave the accelerated window, then inject one bounded slow call.
sleep 7
app_request /fixture/slow >/dev/null
sleep 2
snapshot latency
latency_errors=$phase_errors
latency_p95=$phase_latency
awk -v value="$latency_errors" 'BEGIN { exit !(value + 0 == 0) }'
awk -v value="$latency_p95" 'BEGIN { exit !(value + 0 >= 0.5) }'
AI_OPS_PROMETHEUS_TEST_URL="$prometheus_url" AI_OPS_PIPELINE_CASE=latency CI=true \
  yarn --cwd backstage test aiOps.pipeline.integration.test.ts \
  --watch=false --runInBand
if [ "$run_ollama" = 1 ]; then
  AI_OPS_PROMETHEUS_TEST_URL="$prometheus_url" \
  AI_OPS_OLLAMA_TEST_URL=http://localhost:11435 \
  AI_OPS_PIPELINE_CASE=latency CI=true \
    yarn --cwd backstage test aiOps.ollama.integration.test.ts \
    --watch=false --runInBand
fi

# Recovery is evaluated only after both incidents leave the query window.
sleep 7
app_request / >/dev/null
sleep 2
app_request / >/dev/null
sleep 2
snapshot recovery
recovery_errors=$phase_errors
recovery_latency=$phase_latency
awk -v value="$recovery_errors" 'BEGIN { exit !(value + 0 == 0) }'
awk -v current="$recovery_latency" -v incident="$latency_p95" \
  'BEGIN { exit !(current + 0 < incident + 0) }'
AI_OPS_PROMETHEUS_TEST_URL="$prometheus_url" AI_OPS_PIPELINE_CASE=recovery CI=true \
  yarn --cwd backstage test aiOps.pipeline.integration.test.ts \
  --watch=false --runInBand

missing=$(curl -fsS -G --data-urlencode 'query=sum(increase(http_requests_total{app="incident-fixture",service="missing",environment="development"}[6s]))' "$prometheus_url/api/v1/query" | jq -r '.data.result | length')
[ "$missing" -eq 0 ]

# A future evaluation time avoids a real 121s wait and exercises the adapter's
# timestamp comparison. This is not a real stale source acceptance case.
source_time=$(query "max(timestamp(http_requests_total{$labels}))")
future_time=$(( $(date +%s) + 121 ))
future_freshness=$(curl -fsS -G \
  --data-urlencode "query=max(timestamp(http_requests_total{$labels}))" \
  --data-urlencode "time=$future_time" "$prometheus_url/api/v1/query" |
  jq -r '.data.result[0].value[1] // empty')
[ -n "$source_time" ]
[ -n "$future_freshness" ]
awk -v evaluated="$future_time" -v sampled="$future_freshness" \
  'BEGIN { exit !(evaluated - sampled > 120) }'

printf 'missing_series=%s source_sample=%s future_evaluation=%s simulated_stale_delta=%ss\n' \
  "$missing" "$source_time" "$future_time" \
  "$(awk -v evaluated="$future_time" -v sampled="$future_freshness" 'BEGIN { printf "%.3f", evaluated - sampled }')"
