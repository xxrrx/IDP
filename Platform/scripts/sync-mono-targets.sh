#!/usr/bin/env bash
# Write the Prometheus file_sd list of running Monolithic app containers.
# Containers carry label mono.managed=true and serve metrics on :9090 over the
# mono-apps network, which Prometheus joins. Run as root on the host by
# k3s/auto-bootstrap-microservices.sh (every 2 minutes); safe to run by hand.
set -euo pipefail
platform=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out=${MONO_TARGETS_FILE:-$platform/monitoring/prometheus/mono-targets/mono.json}
tmp=$(mktemp "$out.XXXXXX")
trap 'rm -f "$tmp"' EXIT
docker ps --filter label=mono.managed=true --format '{{.Names}}' |
  sed -n 's/^mono-\([a-z][a-z0-9-]\{0,39\}\)$/\1/p' | sort |
  jq -Rn '[inputs | {targets: ["mono-\(.):9090"], labels: {mono_app: .}}]' > "$tmp"
chmod 0644 "$tmp"
mv "$tmp" "$out"
trap - EXIT
