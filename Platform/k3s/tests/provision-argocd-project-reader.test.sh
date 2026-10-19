#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/../../.." && pwd)
script="$root/Platform/k3s/provision-argocd-project-reader.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
creator=11111111-2222-3333-4444-555555555555
umask 077
printf password > "$tmp/admin-password"
printf '{"appName":"test-app","issuer":"https://keycloak.test/realms/backstage","createdBySub":"%s","state":"access-pending"}\n' "$creator" > "$tmp/project.json"

cat > "$tmp/kubectl" <<'EOF'
#!/bin/sh
if [ "${BAD_ROLE:-false}" = true ]; then
  printf '%s\n' '{"spec":{"roles":[{"name":"reader","groups":["/wrong"],"policies":["p, proj:test-app:reader, applications, get, test-app/*, allow"]}]}}'
else
  printf '%s\n' '{"spec":{"roles":[{"name":"reader","groups":["/project-test-app-readers"],"policies":["p, proj:test-app:reader, applications, get, test-app/*, allow"]}]}}'
fi
EOF
cat > "$tmp/curl" <<'EOF'
#!/bin/sh
method=GET
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -X) method=$2; shift 2 ;;
    -H|--data-binary|--config) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
case "$url" in
  */protocol/openid-connect/token) printf '%s\n' '{"access_token":"synthetic-test-token"}' ;;
  */users/11111111-2222-3333-4444-555555555555)
    printf '%s\n' '{"id":"11111111-2222-3333-4444-555555555555","enabled":true}' ;;
  *'/groups?search='*)
    if [ -f "$TEST_STATE/group" ]; then
      printf '%s\n' '[{"id":"group-id","name":"project-test-app-readers","path":"/project-test-app-readers"}]'
    else
      printf '%s\n' '[]'
    fi ;;
  */groups)
    [ "$method" = POST ] || exit 90
    : > "$TEST_STATE/group"
    count=$(cat "$TEST_STATE/create-count" 2>/dev/null || printf 0)
    printf '%s\n' "$((count + 1))" > "$TEST_STATE/create-count" ;;
  */users/11111111-2222-3333-4444-555555555555/groups/group-id)
    [ "$method" = PUT ] || exit 91
    count=$(cat "$TEST_STATE/put-count" 2>/dev/null || printf 0)
    printf '%s\n' "$((count + 1))" > "$TEST_STATE/put-count" ;;
  *) echo "unexpected fake curl URL" >&2; exit 92 ;;
esac
EOF
chmod +x "$tmp/kubectl" "$tmp/curl" "$script"

run() {
  record_file=${PORTAL_PROJECT_RECORD_FILE:-$tmp/project.json}
  APP_NAME=test-app PORTAL_PROJECT_RECORD_FILE="$record_file" \
  KEYCLOAK_BASE_URL=https://keycloak.test KEYCLOAK_REALM=backstage \
  KEYCLOAK_ISSUER=https://keycloak.test/realms/backstage \
  KEYCLOAK_ADMIN_REALM=master KEYCLOAK_ADMIN_CLIENT_ID=admin-cli \
  KEYCLOAK_ADMIN_USERNAME=admin KEYCLOAK_ADMIN_PASSWORD_FILE="$tmp/admin-password" \
  KUBECTL="$tmp/kubectl" CURL="$tmp/curl" TEST_STATE="$tmp" "$script"
}

run >/dev/null
run >/dev/null
[ "$(cat "$tmp/create-count")" = 1 ]
[ "$(cat "$tmp/put-count")" = 2 ]

if BAD_ROLE=true run >"$tmp/bad.out" 2>&1; then
  echo "bad AppProject role unexpectedly passed" >&2
  exit 1
fi
grep -q 'exact creator group' "$tmp/bad.out"

printf '{"appName":"test-app","issuer":"https://keycloak.test/realms/backstage","createdBySub":"not-a-subject","state":"access-pending"}\n' > "$tmp/bad-project.json"
if APP_NAME=test-app PORTAL_PROJECT_RECORD_FILE="$tmp/bad-project.json" \
  KEYCLOAK_BASE_URL=https://keycloak.test KEYCLOAK_REALM=backstage \
  KEYCLOAK_ISSUER=https://keycloak.test/realms/backstage \
  KEYCLOAK_ADMIN_REALM=master KEYCLOAK_ADMIN_CLIENT_ID=admin-cli \
  KEYCLOAK_ADMIN_USERNAME=admin KEYCLOAK_ADMIN_PASSWORD_FILE="$tmp/admin-password" \
  KUBECTL="$tmp/kubectl" CURL="$tmp/curl" "$script" >"$tmp/sub.out" 2>&1; then
  echo "invalid creator subject unexpectedly passed" >&2
  exit 1
fi
grep -q 'does not match app, issuer, state and immutable creator' "$tmp/sub.out"

for field in app issuer state; do
  case "$field" in
    app) value='{"appName":"other-app","issuer":"https://keycloak.test/realms/backstage","createdBySub":"11111111-2222-3333-4444-555555555555","state":"access-pending"}' ;;
    issuer) value='{"appName":"test-app","issuer":"https://other.test/realms/backstage","createdBySub":"11111111-2222-3333-4444-555555555555","state":"access-pending"}' ;;
    state) value='{"appName":"test-app","issuer":"https://keycloak.test/realms/backstage","createdBySub":"11111111-2222-3333-4444-555555555555","state":"failed"}' ;;
  esac
  printf '%s\n' "$value" > "$tmp/bad-$field.json"
  PORTAL_PROJECT_RECORD_FILE="$tmp/bad-$field.json"
  export PORTAL_PROJECT_RECORD_FILE
  if run >"$tmp/bad-$field.out" 2>&1; then
    echo "mismatched registry $field unexpectedly passed" >&2
    exit 1
  fi
  grep -q 'does not match app, issuer, state and immutable creator' "$tmp/bad-$field.out"
  unset PORTAL_PROJECT_RECORD_FILE
done

chmod 644 "$tmp/project.json"
if run >"$tmp/mode.out" 2>&1; then
  echo "unsafe project record mode unexpectedly passed" >&2
  exit 1
fi
grep -q 'Protected file must have mode' "$tmp/mode.out"

echo 'provision-argocd-project-reader: create/retry/default-deny passed'
