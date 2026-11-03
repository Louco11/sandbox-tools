#!/bin/sh
# Самоподписанный сертификат для проверки TLS локально (шаг Ш1). На сервере — сертификат от ИБ/ACME.
#   sh infra/tls.sh <домен>   → infra/tls/{cert.pem,key.pem} + infra/tls/tls.yml (провайдер Traefik)
set -eu
cd "$(dirname "$0")/.."
DOMAIN=${1:-${SANDBOX_DOMAIN:-tools.localhost}}
GITEA_HOST=${SANDBOX_GITEA_HOST:-git.$DOMAIN}
mkdir -p infra/tls
openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
  -keyout infra/tls/key.pem -out infra/tls/cert.pem \
  -subj "/CN=$DOMAIN" \
  -addext "subjectAltName=DNS:$DOMAIN,DNS:*.$DOMAIN,DNS:$GITEA_HOST" >/dev/null 2>&1
cat > infra/tls/tls.yml <<EOF
tls:
  stores:
    default:
      defaultCertificate:
        certFile: /tls/cert.pem
        keyFile: /tls/key.pem
EOF
echo "готово: самоподписанный сертификат для $DOMAIN (+ *.$DOMAIN, $GITEA_HOST) в infra/tls/"
echo "на сервере замените infra/tls/{cert.pem,key.pem} на настоящие; tls.yml оставьте."
