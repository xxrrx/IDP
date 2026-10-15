#!/bin/sh
set -eu

: "${GITHUB_API_TOKEN:?GITHUB_API_TOKEN is required}"
: "${GITOPS_REPO_SLUG:?GITOPS_REPO_SLUG is required}"
: "${ARGO_REPO_SSH_PRIVATE_KEY_OUTPUT:?ARGO_REPO_SSH_PRIVATE_KEY_OUTPUT is required}"
DEPLOY_KEY_TITLE=${DEPLOY_KEY_TITLE:-argocd-shared-gitops-read}

printf %s "$GITOPS_REPO_SLUG" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || exit 2
umask 077
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
netrc="$workdir/netrc"
printf 'machine api.github.com\nlogin x-access-token\npassword %s\n' "$GITHUB_API_TOKEN" > "$netrc"

# Refuse to rotate an existing key implicitly: GitHub never returns its private
# half. The existing Kubernetes credential must be backed up before rotation.
keys="$workdir/keys.json"
curl -fsS --netrc-file "$netrc" -H 'Accept: application/vnd.github+json' \
  "https://api.github.com/repos/$GITOPS_REPO_SLUG/keys" > "$keys"
if grep -Fq '"title": "'"$DEPLOY_KEY_TITLE"'"' "$keys"; then
  echo "deploy key title already exists; refusing implicit rotation" >&2
  exit 4
fi

ssh-keygen -q -t ed25519 -N '' -C "$DEPLOY_KEY_TITLE" -f "$workdir/id_ed25519"
public_key=$(cat "$workdir/id_ed25519.pub")
payload="$workdir/payload.json"
jq -n --arg title "$DEPLOY_KEY_TITLE" --arg key "$public_key" \
  '{title:$title,key:$key,read_only:true}' > "$payload"
response="$workdir/response.json"
curl -fsS --netrc-file "$netrc" -H 'Accept: application/vnd.github+json' \
  -H 'Content-Type: application/json' --data-binary @"$payload" \
  "https://api.github.com/repos/$GITOPS_REPO_SLUG/keys" > "$response"
jq -e '.read_only == true and (.id | type == "number")' "$response" >/dev/null

install -m 600 "$workdir/id_ed25519" "$ARGO_REPO_SSH_PRIVATE_KEY_OUTPUT"
echo "read-only deploy key created; private key stored at requested protected path"
