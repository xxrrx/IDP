#!/usr/bin/env bash
set -euo pipefail
umask 077

service=${1:?service required}
digest=${2:?image digest required}
source_sha=${3:?source SHA required}
: "${MONO_SSH_HOST:?MONO_SSH_HOST required}"
: "${MONO_SSH_USER:?MONO_SSH_USER required}"
: "${MONO_SSH_PORT:?MONO_SSH_PORT required}"
: "${MONO_SSH_PRIVATE_KEY:?MONO_SSH_PRIVATE_KEY required}"
: "${MONO_SSH_KNOWN_HOSTS:?MONO_SSH_KNOWN_HOSTS required}"

[[ $MONO_SSH_HOST =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || { echo 'Invalid SSH host' >&2; exit 2; }
[[ $MONO_SSH_USER =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo 'Invalid SSH user' >&2; exit 2; }
[[ $MONO_SSH_PORT =~ ^[0-9]+$ ]] && ((10#$MONO_SSH_PORT >= 1 && 10#$MONO_SSH_PORT <= 65535)) || { echo 'Invalid SSH port' >&2; exit 2; }
[[ $service =~ ^[a-z][a-z0-9-]{1,39}$ ]] || { echo 'Invalid service' >&2; exit 2; }
[[ $source_sha =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid source SHA' >&2; exit 2; }
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Invalid digest' >&2; exit 2; }

temp_dir=$(mktemp -d)
trap 'rm -rf "$temp_dir"' EXIT
printf '%s\n' "$MONO_SSH_PRIVATE_KEY" > "$temp_dir/key"
printf '%s\n' "$MONO_SSH_KNOWN_HOSTS" > "$temp_dir/known_hosts"
chmod 600 "$temp_dir/key" "$temp_dir/known_hosts"

ssh -T -i "$temp_dir/key" -p "$MONO_SSH_PORT" \
  -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=10 \
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$temp_dir/known_hosts" \
  "$MONO_SSH_USER@$MONO_SSH_HOST" \
  "deploy $service $digest $source_sha"
