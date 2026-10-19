#!/bin/sh
set -eu

# Provision the immutable project creator into the AppProject's read-only
# Keycloak group. The protected project record must be exported from the
# authenticated portal registry; never derive ownership from catalog metadata.
: "${APP_NAME:?APP_NAME is required}"
: "${PORTAL_PROJECT_RECORD_FILE:?PORTAL_PROJECT_RECORD_FILE is required}"
: "${KEYCLOAK_BASE_URL:?KEYCLOAK_BASE_URL is required}"
: "${KEYCLOAK_REALM:?KEYCLOAK_REALM is required}"
: "${KEYCLOAK_ISSUER:?KEYCLOAK_ISSUER is required}"
: "${KEYCLOAK_ADMIN_REALM:?KEYCLOAK_ADMIN_REALM is required}"
: "${KEYCLOAK_ADMIN_CLIENT_ID:?KEYCLOAK_ADMIN_CLIENT_ID is required}"
: "${KEYCLOAK_ADMIN_USERNAME:?KEYCLOAK_ADMIN_USERNAME is required}"
: "${KEYCLOAK_ADMIN_PASSWORD_FILE:?KEYCLOAK_ADMIN_PASSWORD_FILE is required}"

printf %s "$APP_NAME" | grep -Eq '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' || {
  echo "APP_NAME is invalid" >&2; exit 2;
}
[ "${#APP_NAME}" -le 40 ] || { echo "APP_NAME is too long" >&2; exit 2; }
case "$KEYCLOAK_BASE_URL" in
  https://*|http://localhost:*|http://127.0.0.1:*) ;;
  *) echo "KEYCLOAK_BASE_URL must use HTTPS or loopback HTTP" >&2; exit 2 ;;
esac
for file in "$PORTAL_PROJECT_RECORD_FILE" "$KEYCLOAK_ADMIN_PASSWORD_FILE"; do
  [ -r "$file" ] && [ -s "$file" ] || { echo "Required protected file is unreadable or empty" >&2; exit 2; }
  [ ! -L "$file" ] && [ -f "$file" ] || { echo "Protected path must be a regular file" >&2; exit 2; }
  mode=$(stat -c %a "$file")
  case "$mode" in 600|400) ;; *) echo "Protected file must have mode 0600 or 0400" >&2; exit 2 ;; esac
done

CURL=${CURL:-curl}
JQ=${JQ:-jq}
KUBECTL=${KUBECTL:-kubectl}
KUBECONFIG_PATH=${KUBECONFIG_PATH:-/root/.kube/config}
KUBE_SERVER=${KUBE_SERVER:-https://127.0.0.1:6443}
PROJECT_GROUP="project-$APP_NAME-readers"
PROJECT_GROUP_PATH="/$PROJECT_GROUP"

CREATOR_SUB=$("$JQ" -er --arg app "$APP_NAME" --arg issuer "$KEYCLOAK_ISSUER" '
  select(.appName == $app and .issuer == $issuer) |
  select(.state == "access-pending" or .state == "access-ready") |
  .createdBySub |
  select(type == "string" and test("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"))
' "$PORTAL_PROJECT_RECORD_FILE") || {
  echo "Portal project record does not match app, issuer, state and immutable creator" >&2; exit 2;
}

k() {
  "$KUBECTL" --kubeconfig "$KUBECONFIG_PATH" --server "$KUBE_SERVER" "$@"
}

# Fail closed unless K05 already installed the exact read-only AppProject role.
role_groups=$(k -n argocd get appproject "$APP_NAME" -o json | "$JQ" -r \
  '.spec.roles[] | select(.name == "reader") | .groups[]?')
[ "$role_groups" = "$PROJECT_GROUP_PATH" ] || {
  echo "AppProject reader role does not contain the exact creator group" >&2
  exit 3
}
role_policies=$(k -n argocd get appproject "$APP_NAME" -o json | "$JQ" -r \
  '.spec.roles[] | select(.name == "reader") | .policies[]?')
[ "$role_policies" = "p, proj:$APP_NAME:reader, applications, get, $APP_NAME/*, allow" ] || {
  echo "AppProject reader role is missing the exact read-only policy" >&2
  exit 3
}

umask 077
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
token_request="$workdir/token-request"
token_response="$workdir/token-response"
curl_config="$workdir/curl-config"
uri_encode() { printf %s "$1" | "$JQ" -sRr @uri; }
printf 'client_id=%s&grant_type=password&username=%s&password=%s' \
  "$(uri_encode "$KEYCLOAK_ADMIN_CLIENT_ID")" \
  "$(uri_encode "$KEYCLOAK_ADMIN_USERNAME")" \
  "$("$JQ" -sRr 'sub("[\\r\\n]+$"; "") | @uri' "$KEYCLOAK_ADMIN_PASSWORD_FILE")" > "$token_request"
"$CURL" -fsS -X POST -H 'Content-Type: application/x-www-form-urlencoded' \
  --data-binary "@$token_request" \
  "$KEYCLOAK_BASE_URL/realms/$KEYCLOAK_ADMIN_REALM/protocol/openid-connect/token" \
  > "$token_response"
access_token=$("$JQ" -er '.access_token | select(type == "string" and length > 0)' "$token_response")
printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/json"\n' \
  "$access_token" > "$curl_config"

user_file="$workdir/user.json"
"$CURL" -fsS --config "$curl_config" \
  "$KEYCLOAK_BASE_URL/admin/realms/$KEYCLOAK_REALM/users/$CREATOR_SUB" > "$user_file"
[ "$("$JQ" -r '.id // empty' "$user_file")" = "$CREATOR_SUB" ] || {
  echo "Keycloak subject lookup did not return the immutable creator" >&2; exit 4;
}
[ "$("$JQ" -r '.enabled // false' "$user_file")" = true ] || {
  echo "Keycloak creator is disabled" >&2; exit 4;
}

groups_file="$workdir/groups.json"
"$CURL" -fsS --config "$curl_config" \
  "$KEYCLOAK_BASE_URL/admin/realms/$KEYCLOAK_REALM/groups?search=$PROJECT_GROUP&exact=true" \
  > "$groups_file"
group_id=$("$JQ" -r --arg name "$PROJECT_GROUP" \
  '[.[] | select(.name == $name and .path == ("/" + $name))] | if length == 1 then .[0].id else empty end' \
  "$groups_file")
if [ -z "$group_id" ]; then
  [ "$("$JQ" -r --arg name "$PROJECT_GROUP" '[.[] | select(.name == $name)] | length' "$groups_file")" -eq 0 ] || {
    echo "Keycloak project group lookup is ambiguous" >&2; exit 4;
  }
  create_body="$workdir/create-group.json"
  "$JQ" -nc --arg name "$PROJECT_GROUP" '{name:$name}' > "$create_body"
  "$CURL" -fsS -X POST --config "$curl_config" -H 'Content-Type: application/json' \
    --data-binary "@$create_body" \
    "$KEYCLOAK_BASE_URL/admin/realms/$KEYCLOAK_REALM/groups" >/dev/null
  "$CURL" -fsS --config "$curl_config" \
    "$KEYCLOAK_BASE_URL/admin/realms/$KEYCLOAK_REALM/groups?search=$PROJECT_GROUP&exact=true" \
    > "$groups_file"
  group_id=$("$JQ" -r --arg name "$PROJECT_GROUP" \
    '[.[] | select(.name == $name and .path == ("/" + $name))] | if length == 1 then .[0].id else empty end' \
    "$groups_file")
fi
[ -n "$group_id" ] || { echo "Keycloak project group was not created" >&2; exit 4; }

# Keycloak group membership PUT is idempotent and returns 204 both initially
# and when the user is already a member.
"$CURL" -fsS -X PUT --config "$curl_config" \
  "$KEYCLOAK_BASE_URL/admin/realms/$KEYCLOAK_REALM/users/$CREATOR_SUB/groups/$group_id" \
  >/dev/null
echo "Creator read-only membership is provisioned for $APP_NAME"
