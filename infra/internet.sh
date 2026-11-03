#!/bin/sh
# Открыть стенд в интернет с этой машины (HTTPS на :80/:443) или вернуть локальный HTTP:18000.
#
#   sh infra/internet.sh enable <домен> [--server] [--cert self|dir]
#   sh infra/internet.sh disable
#   sh infra/internet.sh status
#
# Что делает enable:
#   * пишет в .env публичные URL (https://*.<домен>), BIND=0.0.0.0, TLS-entrypoint;
#   * подключает docker-compose.tls.yml (+ server.yml при --server);
#   * кладёт сертификат в infra/tls/ (self-signed или копия из --cert dir с cert.pem+key.pem);
#   * поднимает compose и перевыкатывает тулы под новый домен.
#
# Что НЕ делает (решает человек):
#   * DNS wildcard A/AAAA на публичный IP этой машины;
#   * проброс портов 80/443 на роутере / firewall;
#   * настоящий сертификат (Let's Encrypt / Cloudflare) — положите в infra/tls/ или --cert;
#   * смену KEYCLOAK_ADMIN_PASSWORD / GITEA_ADMIN_PASSWORD.
#
# Без настоящего DNS и портов снаружи откроется только по IP с предупреждением браузера
# о самоподписанном сертификате — этого мало для нормального SSO (нужен совпадающий Host).
set -eu
cd "$(dirname "$0")/.."

die() { printf '✗ %s\n' "$*" >&2; exit 1; }
say() { printf '→ %s\n' "$*"; }
ok()  { printf '  ✓ %s\n' "$*"; }

[ -f .env ] || die "нет .env — сначала sh infra/setup.sh (или make up)"
grep -q '^SANDBOX_REMOTE=1' .env && die "это удалённая рабочая копия, а не сервер стенда"

set_env() {
  if grep -q "^$1=" .env; then
    tmp=$(mktemp); grep -v "^$1=" .env > "$tmp"; cat "$tmp" > .env; rm -f "$tmp"
  fi
  echo "$1=$2" >> .env
}

unset_env() {
  tmp=$(mktemp); grep -v "^$1=" .env > "$tmp" || true; cat "$tmp" > .env; rm -f "$tmp"
}

env_get() {
  sed -n "s/^$1=//p" .env 2>/dev/null | tail -1
}

compose_files_local() {
  files="docker-compose.yml"
  [ -f docker-compose.stand.yml ] && files="$files:docker-compose.stand.yml"
  printf '%s' "$files"
}

compose_files_internet() {
  files=$(compose_files_local)
  files="$files:docker-compose.tls.yml"
  [ "${WITH_SERVER:-0}" = 1 ] && files="$files:docker-compose.server.yml"
  printf '%s' "$files"
}

need_openssl() {
  command -v openssl >/dev/null 2>&1 || die "нужен openssl для сертификата"
}

install_cert_self() {
  need_openssl
  domain=$1
  say "самоподписанный сертификат для $domain"
  sh infra/tls.sh "$domain"
}

install_cert_dir() {
  src=$1
  [ -f "$src/cert.pem" ] && [ -f "$src/key.pem" ] || die "--cert dir: нужны $src/cert.pem и $src/key.pem"
  mkdir -p infra/tls
  cp "$src/cert.pem" "$src/key.pem" infra/tls/
  cat > infra/tls/tls.yml <<EOF
tls:
  stores:
    default:
      defaultCertificate:
        certFile: /tls/cert.pem
        keyFile: /tls/key.pem
EOF
  ok "сертификат из $src → infra/tls/"
}

redeploy() {
  say "compose up"
  docker compose up -d --build --wait
  say "bootstrap (IdP, Gitea OIDC, защита main)"
  sh infra/bootstrap.sh
  say "перевыкатка тулов под новый домен"
  docker compose exec -T deployer rm -f /state/done.json 2>/dev/null || true
  docker compose restart deployer >/dev/null
}

cmd_status() {
  echo "COMPOSE_FILE=$(env_get COMPOSE_FILE)"
  echo "SANDBOX_SCHEME=$(env_get SANDBOX_SCHEME)"
  echo "SANDBOX_DOMAIN=$(env_get SANDBOX_DOMAIN)"
  echo "SANDBOX_HOST=$(env_get SANDBOX_HOST)"
  echo "SANDBOX_BIND=$(env_get SANDBOX_BIND)"
  echo "SANDBOX_ENTRYPOINTS=$(env_get SANDBOX_ENTRYPOINTS)"
  echo "SANDBOX_GITEA_HOST=$(env_get SANDBOX_GITEA_HOST)"
  echo "SANDBOX_GITEA_ROOT_URL=$(env_get SANDBOX_GITEA_ROOT_URL)"
  if [ -f infra/tls/cert.pem ]; then
    openssl x509 -in infra/tls/cert.pem -noout -subject -dates 2>/dev/null || true
  else
    echo "cert: нет infra/tls/cert.pem"
  fi
  docker compose ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}' 2>/dev/null | head -30 || true
}

cmd_disable() {
  say "возврат на локальный HTTP:18000"
  set_env COMPOSE_FILE "$(compose_files_local)"
  set_env SANDBOX_SCHEME http
  set_env SANDBOX_PORT_SUFFIX :18000
  set_env SANDBOX_PUBLIC_PORT 18000
  set_env SANDBOX_ENTRYPOINTS web
  set_env SANDBOX_BIND 127.0.0.1
  set_env SANDBOX_DOMAIN tools.localhost
  set_env SANDBOX_HOST tools.localhost
  set_env SANDBOX_GITEA_SCHEME http
  set_env SANDBOX_GITEA_HOST git.tools.localhost
  set_env SANDBOX_GITEA_SUFFIX :18000
  set_env SANDBOX_GITEA_COOKIE_SECURE false
  set_env SANDBOX_GITEA_ROOT_URL http://git.tools.localhost:18000/
  # убрать пустые/устаревшие хвосты не обязательно — compose читает актуальные
  redeploy
  cat <<EOF

Стенд снова только на этом устройстве.
  Главная: http://tools.localhost:18000
  Gitea:   http://git.tools.localhost:18000
EOF
}

cmd_enable() {
  domain=${1:-}
  [ -n "$domain" ] || die "укажите домен: sh infra/internet.sh enable tools.example.com"
  echo "$domain" | grep -Eq '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' || die "подозрительный домен: $domain"

  CERT_MODE=self
  CERT_DIR=
  WITH_SERVER=0
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --server) WITH_SERVER=1; shift ;;
      --cert)
        [ $# -ge 2 ] || die "--cert self|dir"
        if [ "$2" = self ]; then CERT_MODE=self
        else CERT_MODE=dir; CERT_DIR=$2
        fi
        shift 2
        ;;
      *) die "неизвестный флаг: $1 (ожидается --server и/или --cert self|dir)" ;;
    esac
  done

  [ -f docker-compose.tls.yml ] || die "нет docker-compose.tls.yml — обновите платформу с main"
  [ "$WITH_SERVER" = 1 ] && [ ! -f docker-compose.server.yml ] && die "нет docker-compose.server.yml"

  gitea_host="git.$domain"

  say "публичный режим для $domain"
  set_env COMPOSE_FILE "$(compose_files_internet)"
  set_env SANDBOX_SCHEME https
  set_env SANDBOX_PORT_SUFFIX ''
  set_env SANDBOX_PUBLIC_PORT ''
  set_env SANDBOX_ENTRYPOINTS websecure
  set_env SANDBOX_BIND 0.0.0.0
  set_env SANDBOX_DOMAIN "$domain"
  set_env SANDBOX_HOST "$domain"
  set_env SANDBOX_GITEA_SCHEME https
  set_env SANDBOX_GITEA_HOST "$gitea_host"
  set_env SANDBOX_GITEA_SUFFIX ''
  set_env SANDBOX_GITEA_COOKIE_SECURE true
  # OAuth redirect_uri и ссылки в UI — публичный HTTPS; npm внутри Docker — gitea:3000 отдельно.
  set_env SANDBOX_GITEA_ROOT_URL "https://$gitea_host/"

  case "$CERT_MODE" in
    self) install_cert_self "$domain" ;;
    dir)  install_cert_dir "$CERT_DIR" ;;
  esac

  # Миграции ролей Keycloak/Gitea Postgres — только если включён server-слой.
  if [ "$WITH_SERVER" = 1 ]; then
    say "make env + migrate (keycloak/gitea roles)"
    sh infra/init-env.sh
    docker compose up -d --wait postgres
    docker compose exec -T postgres sh /docker-entrypoint-initdb.d/13-keycloak.sh || true
    docker compose exec -T postgres sh /docker-entrypoint-initdb.d/14-gitea.sh || true
  fi

  redeploy

  cat <<EOF

Стенд слушает 0.0.0.0:80 и :443 (HTTPS).

  Главная:  https://$domain
  Вход:     https://auth.$domain
  Личность: https://id.$domain
  Gitea:    https://$gitea_host
  Тулы:     https://<тул>.$domain

Человеку до «открыто из интернета»:
  1. DNS: A/AAAA на публичный IP + wildcard *.$domain (и $gitea_host).
  2. Роутер/firewall: проброс TCP 80 и 443 на эту машину.
  3. Сертификат: сейчас ${CERT_MODE}; для браузеров без предупреждения —
     положите настоящие cert.pem/key.pem в infra/tls/ и перезапустите:
       docker compose up -d traefik
  4. Смените KEYCLOAK_ADMIN_PASSWORD и пароль человека стенда в Keycloak.
  5. Не публикуйте .env и бэкапы; админ Gitea в живом .env — остаточный риск (Ш4).

Вернуть локально:  sh infra/internet.sh disable
  (или make internet-off)
EOF
}

case "${1:-}" in
  enable)
    shift
    cmd_enable "$@"
    ;;
  disable|off|local)
    cmd_disable
    ;;
  status)
    cmd_status
    ;;
  *)
    die "команды: enable <домен> [--server] [--cert self|dir] | disable | status"
    ;;
esac
