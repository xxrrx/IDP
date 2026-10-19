#!/bin/sh
set -eu

# Create the two ordinary K05 identities in Keycloak. Catalog resolution is by
# the matching email addresses in examples/org.yaml. The immutable registry
# binding is deliberately left to each user's real Backstage OIDC login.
: "${KEYCLOAK_BASE_URL:?KEYCLOAK_BASE_URL is required}"
: "${KEYCLOAK_REALM:?KEYCLOAK_REALM is required}"
: "${KEYCLOAK_ADMIN_TOKEN_FILE:?KEYCLOAK_ADMIN_TOKEN_FILE is required}"
: "${USER_A_PASSWORD_FILE:?USER_A_PASSWORD_FILE is required}"
: "${USER_B_PASSWORD_FILE:?USER_B_PASSWORD_FILE is required}"

case "$KEYCLOAK_BASE_URL" in
  https://*|http://localhost:*|http://127.0.0.1:*) ;;
  *) echo "KEYCLOAK_BASE_URL must use HTTPS or loopback HTTP" >&2; exit 2 ;;
esac
for file in "$KEYCLOAK_ADMIN_TOKEN_FILE" "$USER_A_PASSWORD_FILE" "$USER_B_PASSWORD_FILE"; do
  [ -r "$file" ] && [ -s "$file" ] || { echo "Required credential file is unreadable or empty" >&2; exit 2; }
  [ ! -L "$file" ] && [ -f "$file" ] || { echo "Credential path must be a regular file" >&2; exit 2; }
  mode=$(stat -c %a "$file")
  case "$mode" in
    600|400) ;;
    *) echo "Credential file must have mode 0600 or 0400" >&2; exit 2 ;;
  esac
done

CURL=${CURL:-curl}
JQ=${JQ:-jq}
umask 077
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
curl_config="$workdir/curl-config"
token=$(tr -d '\r\n' < "$KEYCLOAK_ADMIN_TOKEN_FILE")
[ -n "$token" ] || { echo "Admin token is empty" >&2; exit 2; }
printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/json"\n' "$token" > "$curl_config"
unset token

api="$KEYCLOAK_BASE_URL/admin/realms/$KEYCLOAK_REALM"
provision() {
  username=$1 email=$2 first_name=$3 last_name=$4 password_file=$5
  users="$workdir/$username-users.json"
  "$CURL" -fsS --config "$curl_config" \
    "$api/users?exact=true&username=$username" > "$users"
  count=$("$JQ" -r --arg username "$username" '[.[] | select(.username == $username)] | length' "$users")
  [ "$count" -le 1 ] || { echo "Keycloak user lookup is ambiguous: $username" >&2; exit 3; }
  if [ "$count" -eq 0 ]; then
    body="$workdir/$username-create.json"
    "$JQ" -nc --arg username "$username" --arg email "$email" \
      --arg firstName "$first_name" --arg lastName "$last_name" --rawfile password "$password_file" \
      '{username:$username,email:$email,firstName:$firstName,lastName:$lastName,enabled:true,emailVerified:true,credentials:[{type:"password",value:($password | sub("[\\r\\n]+$"; "")),temporary:false}]}' > "$body"
    "$CURL" -fsS -X POST --config "$curl_config" -H 'Content-Type: application/json' \
      --data-binary "@$body" "$api/users" >/dev/null
    "$CURL" -fsS --config "$curl_config" \
      "$api/users?exact=true&username=$username" > "$users"
  fi
  id=$("$JQ" -er --arg username "$username" --arg email "$email" \
    --arg firstName "$first_name" --arg lastName "$last_name" \
    '.[] | select(.username == $username and .email == $email and .firstName == $firstName and .lastName == $lastName and .enabled == true) | .id' "$users")
  groups="$workdir/$username-groups.json"
  "$CURL" -fsS --config "$curl_config" "$api/users/$id/groups" > "$groups"
  "$JQ" -e 'all(.[]; .path != "/platform-admins" and .path != "/platform-operators")' "$groups" >/dev/null || {
    echo "Ordinary user unexpectedly has a privileged group: $username" >&2; exit 3;
  }
  echo "Verified ordinary Keycloak identity: $username"
}

provision k05-user-a k05-user-a@local.test K05 'User A' "$USER_A_PASSWORD_FILE"
provision k05-user-b k05-user-b@local.test K05 'User B' "$USER_B_PASSWORD_FILE"
echo 'Each user must now sign in to Backstage through OIDC before any project ownership is assigned.'
