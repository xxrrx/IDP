#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
platform_dir="$(cd "$script_dir/.." && pwd)"

cd "$platform_dir"

echo "Checking required files"
test -f docker-compose.yml
test -f .env.example
test -f backstage/app-config.compose.yaml
test -f monitoring/prometheus/prometheus.yml

echo "Validating compose syntax"
docker compose config >/dev/null

echo "Validating monitoring YAML"
node - <<'NODE'
const fs = require('fs');
const YAML = require('./backstage/node_modules/yaml');
for (const file of [
  'monitoring/prometheus/prometheus.yml',
  'monitoring/prometheus/alerts/idp.rules.yml',
  'monitoring/alerting/alertmanager.yml',
]) {
  YAML.parse(fs.readFileSync(file, 'utf8'));
}
NODE

echo "Validating Backstage TypeScript"
cd "$platform_dir/backstage"
yarn tsc

echo "Validating deployment shell syntax"
sh -n examples/monolithic-template/content/shared/deploy/deploy.sh

echo "Local repository validation passed"
