#!/usr/bin/env bash
# Update a deck-helper server to the latest main and restart it. Run as the admin user that owns
# /opt/deck-helper (not root, not deckhelper): ./deploy/update.sh
# See docs/DEPLOYMENT.md.
set -euo pipefail

APP_DIR=/opt/deck-helper
cd "$APP_DIR"

if [ -e .env ]; then
  echo "update.sh: $APP_DIR/.env exists. Secrets belong in /etc/deck-helper/deck-helper.env only; remove it first." >&2
  exit 1
fi

git fetch --quiet origin main
git merge --ff-only origin/main
npm ci --no-audit --no-fund
npm run build
sudo systemctl restart deck-helper
sleep 2
systemctl --no-pager --lines=5 status deck-helper
