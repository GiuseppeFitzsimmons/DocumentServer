#!/usr/bin/env bash
# Install the N-slot routing config on the DEV proxy, keeping TLS.
#
# Run ON the dev proxy, as root, after copying deploy/nginx/nginx-proxy-dev-slots.conf
# to /root/nginx-proxy-dev-slots.conf:
#   bash install-dev-slots-proxy.sh            # install
#   bash install-dev-slots-proxy.sh rollback   # restore the previous config
#
# It backs up the live config, swaps in the new one, re-applies the existing
# Let's Encrypt certificate (no new certificate is requested), and rolls back
# automatically if nginx -t fails at any step.
set -euo pipefail

LIVE=/etc/nginx/sites-available/eo.conf
NEW=/root/nginx-proxy-dev-slots.conf
BACKUP=/root/eo.conf.before-slots
DOMAIN=dev.eurobureau.eu

restore() {
  echo "!! Restoring $BACKUP -> $LIVE"
  cp "$BACKUP" "$LIVE"
  nginx -t && systemctl reload nginx
}

if [ "${1:-}" = "rollback" ]; then
  [ -f "$BACKUP" ] || { echo "No backup at $BACKUP"; exit 1; }
  restore
  echo "Rolled back."
  exit 0
fi

[ -f "$NEW" ] || { echo "Missing $NEW (copy it from the repo first)"; exit 1; }
[ -f "$LIVE" ] || { echo "Missing $LIVE"; exit 1; }
[ -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ] || { echo "No certificate for $DOMAIN; aborting"; exit 1; }

# Keep the first backup: re-running must not overwrite it with the new config.
[ -f "$BACKUP" ] || cp "$LIVE" "$BACKUP"
echo "Backup: $BACKUP"

cp "$NEW" "$LIVE"
if ! nginx -t; then restore; echo "New config failed nginx -t; rolled back."; exit 1; fi

# Re-attach the existing certificate: adds the 443 server and the http->https redirect.
if ! certbot install --nginx --cert-name "$DOMAIN" -d "$DOMAIN" --redirect --non-interactive; then
  restore; echo "certbot install failed; rolled back."; exit 1
fi
if ! nginx -t; then restore; echo "Config after certbot failed nginx -t; rolled back."; exit 1; fi

systemctl reload nginx
echo "Installed. Upstreams:"
grep -nE "upstream|server 10\." "$LIVE"
