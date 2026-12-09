#!/bin/sh
# Выполняется на внешнем nginx. Вызывается только через ограниченный sudo из деплоера.
set -eu
HOST=${1:-}
DOMAIN=$(cat /etc/sandbox-tool-tls-domain)
case "$HOST" in
  *".$DOMAIN") ;;
  *) echo "✗ имя вне *.$DOMAIN: $HOST" >&2; exit 2 ;;
esac
printf '%s' "$HOST" | grep -Eq '^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$' || { echo '✗ недопустимое имя' >&2; exit 2; }

command -v certbot >/dev/null
command -v nginx >/dev/null
test -d /var/www/certbot
certbot certonly --webroot -w /var/www/certbot --cert-name "$HOST" -d "$HOST" \
  --non-interactive --keep-until-expiring

available="/etc/nginx/sites-available/$HOST"
enabled="/etc/nginx/sites-enabled/$HOST"
if [ -e "$available" ] || [ -L "$enabled" ]; then
  # Существующий вручную созданный vhost не перезаписываем; certbot выше уже проверил/выпустил сертификат.
  nginx -t
  exit 0
fi

tmp=$(mktemp "/etc/nginx/sites-available/.${HOST}.XXXXXX")
trap 'rm -f "$tmp" "$enabled"; rm -f "$available" 2>/dev/null || true' EXIT HUP INT TERM
sed "s/@HOST@/$HOST/g" /usr/local/share/sandbox-tool-tls/vhost.conf > "$tmp"
mv "$tmp" "$available"
ln -s "$available" "$enabled"
nginx -t
systemctl reload nginx
trap - EXIT HUP INT TERM
echo "✓ TLS и nginx готовы: https://$HOST"
