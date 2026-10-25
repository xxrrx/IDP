#!/bin/sh
set -eu

cd "$(dirname "$0")/../../.."
network=idp-metrics-fixture-net
app_container=idp-metrics-fixture-app
prometheus_container=idp-metrics-fixture-prometheus
image=idp-metrics-template-fixture:local

cleanup() {
  docker rm -f "$prometheus_container" "$app_container" >/dev/null 2>&1 || true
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
