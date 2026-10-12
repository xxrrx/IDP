#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
platform_dir="$(cd "$script_dir/.." && pwd)"

cd "$platform_dir"

echo "Checking required files"
test -f docker-compose.yml
test -f .env.example
test -f backstage/app-config.compose.yaml
test -f postgres/init-databases.sh
test -f vault/config/vault.hcl
test -f k3s/bootstrap-argocd.sh
test -f k3s/argocd-project.yaml
test -f monitoring/prometheus/prometheus.yml

echo "Validating compose syntax"
docker compose config --quiet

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

echo "Validating deployment shell syntax"
sh -n postgres/init-databases.sh
sh -n k3s/bootstrap-argocd.sh

echo "Validating Backstage TypeScript"
cd "$platform_dir/backstage"
yarn tsc

echo "Local repository validation passed"
