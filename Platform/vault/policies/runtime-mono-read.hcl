# Monolithic host helper: read runtime variables of any approved mono service.
# The helper runs as the deploy identity, which already controls the host's
# Docker daemon, so a per-service split would not add a real boundary.
path "kv/data/apps/mono/*" {
  capabilities = ["read"]
}
