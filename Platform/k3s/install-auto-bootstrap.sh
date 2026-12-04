#!/usr/bin/env bash
# Install the Microservice auto-bootstrap timer (run once as root).
# Only projects created after this install are handled automatically; older
# apps keep the manual OP-24/OP-21 procedure so removed apps stay removed.
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Run as root' >&2; exit 2; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
interval=${AUTO_BOOTSTRAP_INTERVAL:-2min}

install -d -o root -g root -m 0755 /etc/idp
if [[ ! -e /etc/idp/auto-bootstrap.conf ]]; then
  printf 'AUTO_BOOTSTRAP_SINCE=%s\n' "${AUTO_BOOTSTRAP_SINCE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}" > /etc/idp/auto-bootstrap.conf
  chmod 0644 /etc/idp/auto-bootstrap.conf
fi

cat > /etc/systemd/system/idp-auto-bootstrap.service <<EOF
[Unit]
Description=IDP Microservice auto-bootstrap (Argo CD app + creator read access)
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$here/auto-bootstrap-microservices.sh
TimeoutStartSec=30min
Nice=5
EOF

cat > /etc/systemd/system/idp-auto-bootstrap.timer <<EOF
[Unit]
Description=Run IDP Microservice auto-bootstrap every $interval

[Timer]
OnBootSec=3min
OnUnitInactiveSec=$interval
Persistent=false

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now idp-auto-bootstrap.timer
cat /etc/idp/auto-bootstrap.conf
systemctl list-timers idp-auto-bootstrap.timer --no-pager
