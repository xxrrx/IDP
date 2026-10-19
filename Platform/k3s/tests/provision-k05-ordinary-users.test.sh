#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/../../.." && pwd)
script="$root/Platform/k3s/provision-k05-ordinary-users.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
umask 077
printf token > "$tmp/token"
printf password-a > "$tmp/a"
printf password-b > "$tmp/b"

cat > "$tmp/curl" <<'EOF'
#!/bin/sh
method=GET url= data_file=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -X) method=$2; shift 2;;
    --data-binary) data_file=${2#@}; shift 2;;
    -H|--config) shift 2;;
    -*) shift;;
    *) url=$1; shift;;
  esac
done
case "$url" in
  *'/users?exact=true&username=k05-user-a') user=a; email=k05-user-a@local.test;;
  *'/users?exact=true&username=k05-user-b') user=b; email=k05-user-b@local.test;;
  */users)
    [ "$method" = POST ] || exit 91
    [ -n "$data_file" ] || exit 93
    case "$(cat "$TEST_STATE/next")" in
      a) jq -e '.credentials[0].value == "password-a" and .firstName == "K05" and .lastName == "User A"' "$data_file" >/dev/null || exit 94;;
      b) jq -e '.credentials[0].value == "password-b" and .firstName == "K05" and .lastName == "User B"' "$data_file" >/dev/null || exit 94;;
    esac
    case "$(cat "$TEST_STATE/next")" in a) : > "$TEST_STATE/a";; b) : > "$TEST_STATE/b";; esac
    exit 0;;
  */users/a/groups|*/users/b/groups)
    if [ "${PRIVILEGED:-false}" = true ] && printf %s "$url" | grep -q '/users/a/'; then
      printf '%s\n' '[{"path":"/platform-admins"}]'
    else
      printf '%s\n' '[]'
    fi
    exit 0;;
  *) exit 92;;
esac
if [ -f "$TEST_STATE/$user" ]; then
  case "$user" in a) last='User A';; b) last='User B';; esac
  printf '[{"id":"%s","username":"k05-user-%s","email":"%s","firstName":"K05","lastName":"%s","enabled":true}]\n' "$user" "$user" "$email" "$last"
else
  printf '%s' "$user" > "$TEST_STATE/next"
  printf '%s\n' '[]'
fi
EOF
chmod +x "$tmp/curl" "$script"

run() {
  KEYCLOAK_BASE_URL=https://keycloak.test KEYCLOAK_REALM=backstage \
  KEYCLOAK_ADMIN_TOKEN_FILE="$tmp/token" USER_A_PASSWORD_FILE="$tmp/a" \
  USER_B_PASSWORD_FILE="$tmp/b" CURL="$tmp/curl" TEST_STATE="$tmp" "$script"
}
run > "$tmp/first.out"
run > "$tmp/retry.out"
grep -q 'sign in to Backstage through OIDC' "$tmp/first.out"
if PRIVILEGED=true run > "$tmp/privileged.out" 2>&1; then
  echo 'privileged ordinary user unexpectedly passed' >&2; exit 1
fi
grep -q 'unexpectedly has a privileged group' "$tmp/privileged.out"
chmod 644 "$tmp/token"
if run > "$tmp/world-readable.out" 2>&1; then
  echo 'world-readable credential file unexpectedly passed' >&2; exit 1
fi
grep -q 'Credential file must have mode' "$tmp/world-readable.out"
echo 'provision-k05-ordinary-users: create/retry/privileged-group and file-mode denial passed'
