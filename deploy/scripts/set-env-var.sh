#!/usr/bin/env bash
# Set one KEY=value in an app box's deploy .env, without a text editor, then restart
# the portal so it picks the value up.
#
# Run ON the app box, as root:
#   bash /opt/euro-office/repo/deploy/scripts/set-env-var.sh DS_PEER_URLS http://10.0.1.11,http://10.0.1.12,http://10.0.1.13
#
# Replaces the line if the key is already there, adds it otherwise, and keeps a backup
# of the previous file (.env.bak-<timestamp>). Prints the line it wrote. Use it only for
# non-secret values: the value is shown in the shell history and on screen.
set -euo pipefail

KEY="${1:?usage: set-env-var.sh KEY VALUE}"
VALUE="${2:?usage: set-env-var.sh KEY VALUE}"
DEPLOY=/opt/euro-office/repo/deploy
ENV_FILE="$DEPLOY/.env"

case "$KEY" in
  *[!A-Z0-9_]*|'') echo "Key must be UPPER_CASE letters, digits, underscores"; exit 1 ;;
esac
[ -f "$ENV_FILE" ] || { echo "No $ENV_FILE on this box"; exit 1; }

BACKUP="$ENV_FILE.bak-$(date +%Y%m%d-%H%M%S)"
cp -p "$ENV_FILE" "$BACKUP"

# Drop any existing line for the key, then append the new one. Same permissions as before.
grep -v "^${KEY}=" "$ENV_FILE" > "$ENV_FILE.tmp" || true
printf '%s=%s\n' "$KEY" "$VALUE" >> "$ENV_FILE.tmp"
chmod --reference="$ENV_FILE" "$ENV_FILE.tmp"
mv "$ENV_FILE.tmp" "$ENV_FILE"

echo "Backup: $BACKUP"
echo "Now:    $(grep "^${KEY}=" "$ENV_FILE")"

echo "Restarting the portal so it reads the new value..."
cd "$DEPLOY"
docker compose -f docker-compose.multi.yml up -d portal
echo "Value inside the portal container:"
docker compose -f docker-compose.multi.yml exec -T portal printenv "$KEY" || echo "(not visible yet: the new compose file arrives with the next deploy)"
