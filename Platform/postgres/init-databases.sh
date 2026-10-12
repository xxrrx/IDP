#!/bin/sh
set -eu

create_role_and_database() {
  database="$1"
  username="$2"
  password="$3"

  psql --set ON_ERROR_STOP=1 --username "$POSTGRES_ADMIN_USER" --dbname postgres \
    --set username="$username" --set password="$password" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'username', :'password')
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = :'username') \gexec
SQL

  if ! psql --username "$POSTGRES_ADMIN_USER" --dbname postgres --tuples-only \
    --command "SELECT 1 FROM pg_database WHERE datname = '$database'" | grep -q 1; then
    createdb --username "$POSTGRES_ADMIN_USER" --owner "$username" "$database"
  fi
}

create_role_and_database backstage "$BACKSTAGE_DB_USER" "$BACKSTAGE_DB_PASSWORD"
create_role_and_database keycloak "$KEYCLOAK_DB_USER" "$KEYCLOAK_DB_PASSWORD"
