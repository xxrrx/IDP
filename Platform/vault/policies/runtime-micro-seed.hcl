# Host auto-bootstrap timer: create the placeholder runtime secret of a new
# Microservice app so its ExternalSecret becomes Ready and Argo CD reports
# Healthy. Create-only: cannot read values, overwrite or delete anything.
# `+` matches exactly one path segment (demo-<app>/<service>).
path "kv/data/apps/micro/+/+" {
  capabilities = ["create"]
}

path "kv/metadata/apps/micro/+/+" {
  capabilities = ["read"]
}
