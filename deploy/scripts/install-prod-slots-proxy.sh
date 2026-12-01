#!/usr/bin/env bash
# Install the N-slot routing config on the PROD proxy, keeping TLS and geo-blocking.
#
# Run ON the prod proxy, as root, after copying deploy/nginx/nginx-proxy-prod-slots.conf to
# /root/nginx-proxy-prod-slots.conf:
#   bash install-prod-slots-proxy.sh            # install
#   bash install-prod-slots-proxy.sh rollback   # restore the previous config
#
# It refuses to switch unless (1) every slot box already runs the new portal code (the old
# code has no cross-box force-save/drop, so two boxes on it would break exports and
# restores) and (2) nobody has an editor open right now (their websockets would be orphaned
# by the switch). FORCE=1 skips check 2 only. It backs up the live config, swaps in the new
# one, re-applies the existing certificate (no new certificate is requested), and rolls
# back automatically if nginx -t fails at any step.
set -euo pipefail

LIVE=/etc/nginx/sites-available/eurobureau.conf
NEW=/root/nginx-proxy-prod-slots.conf
BACKUP=/root/eurobureau.conf.before-slots
DOMAIN=eurobureau.eu
SLOT_BOXES="10.0.0.11 10.0.0.12"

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
[ -s /etc/nginx/geo-whitelist.conf ] || { echo "geo-whitelist.conf is missing or empty; aborting"; exit 1; }

echo "Checking the slot boxes..."
for ip in $SLOT_BOXES; do
  # New portal code answers this route with {"moved":...}; the old code answers 404.
  out=$(curl -s -m 10 "http://$ip/api/ds/callback/session-moved?fileId=00000000-0000-4000-8000-000000000000" || true)
  case "$out" in
    *'"moved"'*) echo "  $ip: new code" ;;
    *) echo "  $ip: still on the OLD code (or unreachable). Upgrade it first (Blue-Green (Prod)). Aborting."; exit 1 ;;
  esac
done

if [ "${FORCE:-0}" != "1" ]; then
  for ip in $SLOT_BOXES; do
    out=$(curl -s -m 10 "http://$ip/api/internal/forcesave/active" || true)
    case "$out" in
      *'"count":0'*) ;;
      *) echo "  $ip reports open editors: $out"; echo "Someone is editing. Wait until nobody is, or run with FORCE=1 knowing their sessions are cut."; exit 1 ;;
    esac
  done
  echo "  no open editors"
fi

# Keep the first backup: re-running must not overwrite it with the new config.
[ -f "$BACKUP" ] || cp "$LIVE" "$BACKUP"
echo "Backup: $BACKUP"

cp "$NEW" "$LIVE"
if ! nginx -t; then restore; echo "New config failed nginx -t; rolled back."; exit 1; fi

# Re-attach the existing certificate: adds the 443 server and the http->https redirect.
if ! certbot install --nginx --cert-name "$DOMAIN" -d "$DOMAIN" -d "www.$DOMAIN" --redirect --non-interactive; then
  restore; echo "certbot install failed; rolled back."; exit 1
fi
if ! nginx -t; then restore; echo "Config after certbot failed nginx -t; rolled back."; exit 1; fi

systemctl reload nginx
echo "Installed. Upstreams:"
grep -nE "upstream|server 10\." "$LIVE"
