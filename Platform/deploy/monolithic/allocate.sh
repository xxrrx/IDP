#!/usr/bin/env bash
# Platform-owned Monolithic allocator. Install root-owned at
# /opt/idp/bin/mono-allocate (mode 0755). The deploy helper reaches it only
# through `sudo -n /opt/idp/bin/mono-allocate <service>` from the control key.
#
# Creates /opt/idp/apps/<service>/deploy.conf with the next free loopback port
# from the range in /opt/idp/allocator.conf. Idempotent: an existing allocation
# is returned unchanged. The caller never chooses the port, image or network.
set -euo pipefail
umask 022

if [[ ${MONO_LOCAL_TEST:-0} == 1 && -z ${SUDO_USER:-} ]]; then
  config_root=${MONO_TEST_CONFIG_ROOT:?test config root required}
  settings=${MONO_TEST_ALLOCATOR_CONF:?test allocator config required}
  lock_file=$config_root/.allocate.lock
else
  [[ $(id -u) == 0 ]] || { echo 'Allocator requires root' >&2; exit 2; }
  config_root=/opt/idp/apps
  settings=/opt/idp/allocator.conf
  lock_file=/run/lock/mono-allocate.lock
fi

[[ $# -eq 1 ]] || { echo 'Usage: mono-allocate <service>' >&2; exit 2; }
service=$1
[[ $service =~ ^[a-z][a-z0-9-]{1,39}$ && $service =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ ]] || {
  echo 'Invalid service' >&2; exit 2;
}

root_owned_readonly() {
  [[ ! -L $1 && $(stat -c %u "$1") == 0 ]] && (( (8#$(stat -c %a "$1") & 8#022) == 0 ))
}
root_owned_readonly "$config_root" || { echo 'Configuration root invalid' >&2; exit 1; }
[[ -f $settings ]] && root_owned_readonly "$settings" || { echo 'Allocator settings invalid' >&2; exit 1; }

# Only the expected keys are read; the file is never sourced.
setting() { sed -n "s/^$1=\([A-Za-z0-9_.-]*\)\$/\1/p" "$settings" | tail -n 1; }
image_account=$(setting MONO_IMAGE_ACCOUNT)
port_min=$(setting MONO_PORT_MIN)
port_max=$(setting MONO_PORT_MAX)
network=$(setting MONO_DOCKER_NETWORK)
max_allocations=$(setting MONO_MAX_ALLOCATIONS)
max_allocations=${max_allocations:-200}
runtime_secrets=$(setting MONO_RUNTIME_SECRETS)
runtime_secrets=${runtime_secrets:-none}
[[ $image_account =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo 'Allocator image account invalid' >&2; exit 1; }
[[ $port_min =~ ^[0-9]{4,5}$ && $port_max =~ ^[0-9]{4,5}$ ]] \
  && (( 10#$port_min >= 1024 && 10#$port_min <= 10#$port_max && 10#$port_max <= 65535 )) \
  || { echo 'Allocator port range invalid' >&2; exit 1; }
[[ $network =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || { echo 'Allocator network invalid' >&2; exit 1; }
[[ $max_allocations =~ ^[0-9]{1,4}$ ]] || { echo 'Allocator limit invalid' >&2; exit 1; }
[[ $runtime_secrets == none || $runtime_secrets == vault ]] || { echo 'Allocator runtime secrets mode invalid' >&2; exit 1; }

image_repo="docker.io/$image_account/$service"
service_dir=$config_root/$service
config=$service_dir/deploy.conf

exec 9>"$lock_file"
flock -w 10 9 || { echo 'Allocator busy' >&2; exit 1; }

report() {
  printf '{"state":"allocated","created":%s,"port":%d,"imageRepository":"%s","network":"%s"}\n' \
    "$1" "$2" "$3" "$4"
}

if [[ -e $config || -L $config || -L $service_dir ]]; then
  [[ ! -L $service_dir && ! -L $config && -f $config ]] \
    && root_owned_readonly "$service_dir" && root_owned_readonly "$config" \
    || { echo 'Existing allocation invalid' >&2; exit 1; }
  existing_port=$(sed -n 's/^MONO_HOST_PORT=\([0-9]\{1,5\}\)$/\1/p' "$config" | tail -n 1)
  existing_repo=$(sed -n 's/^MONO_IMAGE_REPO=\([a-z0-9./_-]*\)$/\1/p' "$config" | tail -n 1)
  existing_network=$(sed -n 's/^MONO_DOCKER_NETWORK=\([a-zA-Z0-9_.-]*\)$/\1/p' "$config" | tail -n 1)
  [[ -n $existing_port && -n $existing_repo && -n $existing_network ]] || {
    echo 'Existing allocation incomplete' >&2; exit 1;
  }
  report false "$existing_port" "$existing_repo" "$existing_network"
  exit 0
fi

declare -A used=()
allocations=0
for other in "$config_root"/*/deploy.conf; do
  [[ -f $other ]] || continue
  allocations=$((allocations + 1))
  p=$(sed -n 's/^MONO_HOST_PORT=\([0-9]\{1,5\}\)$/\1/p' "$other" | tail -n 1)
  [[ -n $p ]] && used[$((10#$p))]=1
done
(( allocations < 10#$max_allocations )) || { echo 'Allocation limit reached' >&2; exit 1; }
# Ports already bound by anything on the host (platform services, K3s, ...).
while read -r local_address; do
  p=${local_address##*:}
  [[ $p =~ ^[0-9]+$ ]] && used[$((10#$p))]=1
done < <(ss -Htln 2>/dev/null | awk '{print $4}')
for p in ${MONO_TEST_BUSY_PORTS:-}; do
  [[ -z ${SUDO_USER:-} && $p =~ ^[0-9]+$ ]] && used[$p]=1
done

port=''
for ((candidate = 10#$port_min; candidate <= 10#$port_max; candidate++)); do
  if [[ -z ${used[$candidate]:-} ]]; then port=$candidate; break; fi
done
[[ -n $port ]] || { echo 'No free port in allocator range' >&2; exit 1; }

install -d -o 0 -g 0 -m 0755 "$service_dir"
tmp=$(mktemp "$service_dir/.deploy.conf.XXXXXX")
trap 'rm -f "$tmp"' EXIT
printf 'MONO_IMAGE_REPO=%s\nMONO_HOST_PORT=%d\nMONO_DOCKER_NETWORK=%s\nMONO_VOLUME_NAME=none\n' \
  "$image_repo" "$port" "$network" > "$tmp"
# New apps read runtime variables from Vault kv/apps/mono/<service>.
[[ $runtime_secrets == vault ]] && printf 'MONO_RUNTIME_SECRETS=vault\n' >> "$tmp"
chown 0:0 "$tmp"
chmod 0644 "$tmp"
mv -f "$tmp" "$config"
trap - EXIT
logger -t mono-allocate "allocated service=$service port=$port by=${SUDO_USER:-local}" 2>/dev/null || true
report true "$port" "$image_repo" "$network"
