#!/bin/sh
# База Gitea для боевого режима (шаг Ш3). Локально Gitea хранит всё в sqlite (файле тома) и сюда не ходит.
# В боевом режиме (docker-compose.server.yml) Gitea переключается на эту базу. Отдельная база и своя роль.
# ВАЖНО: переключение существующей Gitea с sqlite на Postgres — это миграция данных, а не тумблер; на новом
# сервере база пустая и Gitea провижинится с нуля (bootstrap). Идемпотентно; на живом стенде — make migrate.
set -eu

exists_role=$(psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='gitea_service'" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB")
if [ "$exists_role" = 1 ]; then
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER ROLE gitea_service LOGIN PASSWORD '${PG_GITEA_PASSWORD}'" >/dev/null
else
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE ROLE gitea_service LOGIN PASSWORD '${PG_GITEA_PASSWORD}'" >/dev/null
fi
exists_db=$(psql -tAc "SELECT 1 FROM pg_database WHERE datname='gitea'" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB")
if [ "$exists_db" != 1 ]; then
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE DATABASE gitea OWNER gitea_service" >/dev/null
  echo "  создана база gitea (владелец gitea_service)"
fi
echo "gitea: база готова"
