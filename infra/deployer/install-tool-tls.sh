#!/bin/sh
# Одноразовая установка на внешнем nginx под root. Файлы рядом копируются локальным вызывающим скриптом/человеком.
set -eu
DOMAIN=${1:-}
printf '%s' "$DOMAIN" | grep -Eq '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' || { echo '✗ укажите домен песочницы' >&2; exit 2; }
BASE=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
install -m 755 "$BASE/tool-tls.sh" /usr/local/sbin/sandbox-tool-tls
install -d -m 755 /usr/local/share/sandbox-tool-tls
install -m 644 "$BASE/tool-tls.conf" /usr/local/share/sandbox-tool-tls/vhost.conf
printf '%s\n' "$DOMAIN" > /etc/sandbox-tool-tls-domain
chmod 644 /etc/sandbox-tool-tls-domain
printf 'deploy ALL=(root) NOPASSWD: /usr/local/sbin/sandbox-tool-tls *\n' > /etc/sudoers.d/sandbox-tool-tls
chmod 440 /etc/sudoers.d/sandbox-tool-tls
visudo -cf /etc/sudoers.d/sandbox-tool-tls
nginx -t
systemctl enable --now certbot.timer 2>/dev/null || true
echo "✓ автоматическая выдача TLS для *.$DOMAIN установлена"
