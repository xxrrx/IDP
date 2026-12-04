# Backstage Runtime config tab: manage runtime variables of every generated
# app. Project ownership is enforced by Backstage (portal registry) before any
# call; Vault limits the blast radius to kv/apps/*. No delete: removing a
# variable rewrites the secret without it, keeping version history.
path "kv/data/apps/*" {
  capabilities = ["create", "read", "update"]
}

path "kv/metadata/apps/*" {
  capabilities = ["read", "list"]
}
