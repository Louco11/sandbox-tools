#!/bin/sh
# База Keycloak для боевого режима (шаг Ш2). В dev-режиме Keycloak (start-dev) использует свою файловую БД и сюда
# не ходит — эта база просто стоит наготове. В боевом режиме (docker-compose.server.yml, start) Keycloak хранит
# реалм, клиентов и сессии здесь, а не в файле тома. Отдельная база и своя роль — Keycloak не видит данные источников.
# Идемпотентно: на свежем томе — при инициализации, на живом стенде — через `make migrate`.
set -eu

exists_role=$(psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='keycloak_service'" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB")
if [ "$exists_role" = 1 ]; then
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -c "ALTER ROLE keycloak_service LOGIN PASSWORD '${PG_KEYCLOAK_PASSWORD}'" >/dev/null
else
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -c "CREATE ROLE keycloak_service LOGIN PASSWORD '${PG_KEYCLOAK_PASSWORD}'" >/dev/null
fi

exists_db=$(psql -tAc "SELECT 1 FROM pg_database WHERE datname='keycloak'" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB")
if [ "$exists_db" != 1 ]; then
  # CREATE DATABASE — вне транзакции, отдельной командой.
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -c "CREATE DATABASE keycloak OWNER keycloak_service" >/dev/null
  echo "  создана база keycloak (владелец keycloak_service)"
fi
echo "keycloak: база готова"
