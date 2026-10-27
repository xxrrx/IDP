#!/bin/sh
set -eu

container=idp-prometheus-metrics-directory-mount-test
if docker container inspect "$container" >/dev/null 2>&1; then
  echo "Refusing to reuse existing fixture container $container" >&2
  exit 2
fi

fixture_dir=$(mktemp -d)
chmod 755 "$fixture_dir"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  unlink "$fixture_dir/microservice-metrics-targets.json" 2>/dev/null || true
  unlink "$fixture_dir/prometheus.yml" 2>/dev/null || true
  rmdir "$fixture_dir" 2>/dev/null || true
}
trap cleanup EXIT

cat > "$fixture_dir/prometheus.yml" <<'EOF'
global:
  scrape_interval: 1m
scrape_configs:
  - job_name: atomic-refresh-proof
    file_sd_configs:
      - files: [/etc/prometheus/file_sd/microservice-metrics-targets.json]
        refresh_interval: 1s
EOF
printf '[{"targets":["old.invalid:9090"]}]\n' > "$fixture_dir/microservice-metrics-targets.json"
docker run -d --name "$container" --user 65534:65534 \
  -v "$fixture_dir/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
  -v "$fixture_dir:/etc/prometheus/file_sd:ro" \
  prom/prometheus:v3.5.0 \
  --config.file=/etc/prometheus/prometheus.yml \
  --storage.tsdb.path=/tmp/prometheus >/dev/null

attempt=0
until docker exec "$container" wget -qO- http://127.0.0.1:9090/api/v1/targets |
  grep -Fq 'old.invalid:9090'; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 20 ] || { echo 'Prometheus did not load initial file_sd target' >&2; exit 1; }
  sleep 1
done

replacement=$(mktemp "$fixture_dir/.targets.XXXXXX")
printf '[{"targets":["new.invalid:9090"]}]\n' > "$replacement"
chmod 444 "$replacement"
mv "$replacement" "$fixture_dir/microservice-metrics-targets.json"

attempt=0
until response=$(docker exec "$container" wget -qO- http://127.0.0.1:9090/api/v1/targets) &&
  printf '%s' "$response" | grep -Fq 'new.invalid:9090' &&
  ! printf '%s' "$response" | grep -Fq 'old.invalid:9090'; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 20 ] || { echo 'Prometheus did not refresh the atomic file_sd replacement' >&2; exit 1; }
  sleep 1
done
printf '%s\n' 'Prometheus metrics directory mount atomic refresh: PASS'
