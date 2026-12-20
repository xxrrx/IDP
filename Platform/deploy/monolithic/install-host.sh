#!/usr/bin/env bash
# One-time (and idempotent) host setup for automatic Monolithic allocation.
# Run as root from the platform checkout:
#   sudo MONO_IMAGE_ACCOUNT=<dockerhub-account> deploy/monolithic/install-host.sh
#
# After this, Backstage allocates /opt/idp/apps/<app>/deploy.conf itself during
# the Monolithic template; the operator no longer picks ports by hand.
set -euo pipefail
umask 077

[[ $(id -u) == 0 ]] || { echo 'Run as root' >&2; exit 2; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
platform=$(cd "$here/../.." && pwd)
deploy_user=${MONO_DEPLOY_USER:-mono-deploy}
image_account=${MONO_IMAGE_ACCOUNT:?set MONO_IMAGE_ACCOUNT to the Docker Hub account}
port_min=${MONO_PORT_MIN:-18080}
port_max=${MONO_PORT_MAX:-18999}
network=${MONO_DOCKER_NETWORK:-mono-apps}
env_file=${PLATFORM_ENV_FILE:-$platform/.env}
key_file=$platform/.secrets/mono-control

id "$deploy_user" >/dev/null 2>&1 || { echo "User $deploy_user does not exist" >&2; exit 1; }
[[ $image_account =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo 'Invalid MONO_IMAGE_ACCOUNT' >&2; exit 2; }

# 1. Helper and allocator, root-owned.
install -d -o root -g root -m 0755 /opt/idp /opt/idp/bin /opt/idp/apps
install -o root -g root -m 0755 "$here/host-helper.sh" /opt/idp/bin/mono-deploy-helper
install -o root -g root -m 0755 "$here/allocate.sh" /opt/idp/bin/mono-allocate

# 2. Allocator policy. Existing files are kept so a rerun never moves ranges.
if [[ ! -e /opt/idp/allocator.conf ]]; then
  printf 'MONO_IMAGE_ACCOUNT=%s\nMONO_PORT_MIN=%s\nMONO_PORT_MAX=%s\nMONO_DOCKER_NETWORK=%s\nMONO_MAX_ALLOCATIONS=200\n' \
    "$image_account" "$port_min" "$port_max" "$network" > /opt/idp/allocator.conf.tmp
  install -o root -g root -m 0644 /opt/idp/allocator.conf.tmp /opt/idp/allocator.conf
  rm -f /opt/idp/allocator.conf.tmp
  echo 'Created /opt/idp/allocator.conf'
else
  echo 'Kept existing /opt/idp/allocator.conf'
fi

# 2b. Runtime variables: enable Vault for new allocations once the mono
# AppRole credentials exist (vault/scripts/configure-runtime-secrets.sh setup).
# Existing allocations are not changed.
if ! grep -q '^MONO_RUNTIME_SECRETS=' /opt/idp/allocator.conf; then
  if [[ -s /opt/idp/vault/mono-runtime.secret-id ]]; then
    printf 'MONO_RUNTIME_SECRETS=vault\n' >> /opt/idp/allocator.conf
    echo 'New allocations read runtime variables from Vault'
  else
    echo 'Vault mono credentials missing; run vault/scripts/configure-runtime-secrets.sh setup, then rerun this script to enable runtime variables'
  fi
fi

# 2c. Public routing: Caddy reaches mono-<app>:8080 over the mono-apps
# network (created by `docker compose up -d proxy`). Move allocations still on
# the default bridge to it; running containers are connected now, and the
# next deploy recreates them on the new network.
if grep -q '^MONO_DOCKER_NETWORK=bridge$' /opt/idp/allocator.conf; then
  sed -i 's/^MONO_DOCKER_NETWORK=bridge$/MONO_DOCKER_NETWORK=mono-apps/' /opt/idp/allocator.conf
  echo 'New allocations use the mono-apps network'
fi
if docker network inspect mono-apps >/dev/null 2>&1; then
  for conf in /opt/idp/apps/*/deploy.conf; do
    [[ -f $conf && ! -L $conf ]] || continue
    if grep -q '^MONO_DOCKER_NETWORK=bridge$' "$conf"; then
      sed -i 's/^MONO_DOCKER_NETWORK=bridge$/MONO_DOCKER_NETWORK=mono-apps/' "$conf"
      app=$(basename "$(dirname "$conf")")
      if docker inspect "mono-$app" >/dev/null 2>&1; then
        docker network connect mono-apps "mono-$app" 2>/dev/null || true
      fi
      echo "Moved $app to the mono-apps network"
    fi
  done
else
  echo 'mono-apps network missing; run docker compose --profile public up -d proxy, then rerun this script' >&2
fi

# 3. Narrow sudo rule: the deploy user may run only the allocator as root.
sudoers=$(mktemp)
printf '%s ALL=(root) NOPASSWD: /opt/idp/bin/mono-allocate\n' "$deploy_user" > "$sudoers"
visudo -cf "$sudoers" >/dev/null
install -o root -g root -m 0440 "$sudoers" /etc/sudoers.d/mono-deploy-allocate
rm -f "$sudoers"

# 4. Control key for Backstage (status + allocate only, never deploy).
install -d -m 0700 "$platform/.secrets"
if [[ ! -f $key_file ]]; then
  ssh-keygen -q -t ed25519 -N '' -C 'backstage-mono-control' -f "$key_file"
fi
home=$(getent passwd "$deploy_user" | cut -d: -f6)
auth=$home/.ssh/authorized_keys
install -d -o "$deploy_user" -g "$(id -gn "$deploy_user")" -m 0700 "$home/.ssh"
touch "$auth"
pub=$(cut -d' ' -f1,2 "$key_file.pub")
if ! grep -qF "$pub" "$auth"; then
  printf 'restrict,command="/opt/idp/bin/mono-deploy-helper --ssh-control" %s backstage-mono-control\n' "$pub" >> "$auth"
  echo 'Authorized the Backstage control key'
fi
chown "$deploy_user:$(id -gn "$deploy_user")" "$auth"
chmod 0600 "$auth"

# 5. Hand the private key to Backstage through .env (only if not set yet).
if [[ -f $env_file ]] && ! grep -qE '^MONO_CONTROL_SSH_PRIVATE_KEY_B64=.+' "$env_file"; then
  cp -p "$env_file" "$env_file.bak.$(date -u +%Y%m%dT%H%M%SZ)"
  sed -i '/^MONO_CONTROL_SSH_PRIVATE_KEY_B64=/d' "$env_file"
  printf 'MONO_CONTROL_SSH_PRIVATE_KEY_B64=%s\n' "$(base64 -w0 "$key_file")" >> "$env_file"
  echo "Added MONO_CONTROL_SSH_PRIVATE_KEY_B64 to $env_file (backup kept)"
fi

# 6. Self-check through the real forced command, without changing state.
if su -s /bin/sh "$deploy_user" -c 'sudo -n -l /opt/idp/bin/mono-allocate' >/dev/null 2>&1; then
  echo 'sudo rule verified'
else
  echo 'sudo rule check failed' >&2; exit 1
fi
echo 'Done. Recreate Backstage so it reads the control key: docker compose up -d backstage'
