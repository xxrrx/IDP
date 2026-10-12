#!/bin/sh
set -eu

# Docker Compose substitutes an unset optional variable with an empty string.
# Backstage treats an empty GitHub token as invalid configuration, while an
# absent token cleanly disables the optional integration.
if [ -z "${GITHUB_TOKEN:-}" ]; then
  unset GITHUB_TOKEN
fi

exec "$@"
