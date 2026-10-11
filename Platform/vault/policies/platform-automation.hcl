path "kv/data/platform/github" {
  capabilities = ["read"]
}

path "kv/data/platform/dockerhub/ci" {
  capabilities = ["read"]
}

path "kv/data/platform/deploy/*" {
  capabilities = ["read"]
}

path "ssh/sign/deploy" {
  capabilities = ["update"]
}
