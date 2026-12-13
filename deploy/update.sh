#!/usr/bin/env bash
# Update a deck-helper server to the latest main, check it (typecheck, tests, build) and restart it.
# Run as the admin user that owns /opt/deck-helper (not root, not deckhelper): ./deploy/update.sh
# See docs/DEPLOYMENT.md.
set -euo pipefail

APP_DIR=/opt/deck-helper
cd "$APP_DIR"

if [ -e .env ]; then
  echo "update.sh: $APP_DIR/.env exists. Secrets belong in /etc/deck-helper/deck-helper.env only; remove it first." >&2
  exit 1
fi

previous=$(git rev-parse HEAD)
git fetch --quiet origin main
git merge --ff-only origin/main
npm ci --no-audit --no-fund

# The new code must pass its checks before the service is restarted onto it. The tests bring their own in-process
# database; the variable is dropped so that they can never reach the real one.
if ! (npm run typecheck && env -u DECKHELPER_DATABASE_URL npm test && npm run build); then
  echo "update.sh: the checks failed on $(git rev-parse --short HEAD); going back to $(git rev-parse --short "$previous")." >&2
  git reset --quiet --keep "$previous"
  npm ci --no-audit --no-fund
  npm run build
  echo "update.sh: not updated. The service was not restarted and still runs the previous version." >&2
  exit 1
fi

sudo systemctl restart deck-helper
sleep 2
systemctl --no-pager --lines=5 status deck-helper
