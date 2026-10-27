#!/usr/bin/env bash
# Reviewed deployment entry point: backup, build, replace only Backstage, readiness.
set -euo pipefail
umask 077
platform_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$platform_dir"
# Resolve the same COMPOSE_FILE/.env overrides for validation, build and start.
# Explicit -f flags here would discard the configured Kubernetes observer.
docker compose config --quiet
python3 scripts/backup-databases.py
docker compose images -q backstage > .secrets/thuc-previous-backstage-image
docker compose build backstage > /tmp/thuc-backstage-final-build.log 2>&1
docker compose up -d --no-deps backstage
for attempt in $(seq 1 60); do
  if docker compose exec -T backstage node -e "fetch('http://localhost:7007/.backstage/health/v1/readiness').then(async r=>{const b=await r.json();if(!r.ok||b.status!=='ok')process.exit(1)}).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    printf '%s\n' 'Backstage readiness passed.'
    exit 0
  fi
  sleep 2
done
printf '%s\n' 'Backstage readiness failed. Use the recorded image and private backups for recovery.' >&2
exit 1
