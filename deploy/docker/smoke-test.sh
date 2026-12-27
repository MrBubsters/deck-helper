#!/usr/bin/env bash
# Start a built image the ways docs/DOCKER.md describes and check that it answers. CI runs this before publishing.
# Usage: deploy/docker/smoke-test.sh <image>. Needs Docker with compose, curl, and port 8787 free.
set -euo pipefail

export DECKHELPER_IMAGE=${1:?usage: smoke-test.sh <image>}
here=$(cd "$(dirname "$0")" && pwd)
url=http://127.0.0.1:8787
env_file=$(mktemp)
# project names of their own, so this never touches (or deletes the volumes of) a real deployment
local_stack=(docker compose -p "dh-smoke-local-$$" -f "$here/compose.local.yaml")
hosted_stack=(docker compose -p "dh-smoke-$$" --env-file "$env_file" -f "$here/compose.yaml")

cat > "$env_file" <<ENV
POSTGRES_PASSWORD=smoketest
DECKHELPER_AUTH_SECRET=smoke-test-secret-smoke-test-secret
DECKHELPER_PUBLIC_URL=https://deck.example.com
RESEND_API_KEY=re_not_a_real_key
DECKHELPER_MAIL_FROM=deck-helper <login@mail.example.com>
ENV

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    "${local_stack[@]}" logs || true
    "${hosted_stack[@]}" logs || true
  fi
  "${local_stack[@]}" down -v >/dev/null 2>&1 || true
  "${hosted_stack[@]}" down -v >/dev/null 2>&1 || true
  rm -f "$env_file"
  exit "$status"
}
trap cleanup EXIT

fail() { echo "smoke test failed: $1" >&2; exit 1; }
status_of() { curl -s -o /dev/null -w '%{http_code}' "$url$1"; }

echo "== a bare run refuses to serve without accounts"
if output=$(timeout 60 docker run --rm "$DECKHELPER_IMAGE" 2>&1); then fail "it started"; fi
grep -q "without a login" <<<"$output" || fail "unexpected output: $output"

echo "== local mode"
"${local_stack[@]}" up -d --no-build --wait
[ "$(status_of /)" = 200 ] || fail "the UI did not load"
curl -sf "$url/" | grep -q '<div id="root">' || fail "the page is not the built UI"
[ "$(status_of /api/decks)" = 200 ] || fail "the deck list did not load"
"${local_stack[@]}" exec -T app dh deck list >/dev/null || fail "the dh CLI did not run"
"${local_stack[@]}" down -v

echo "== hosted mode"
"${hosted_stack[@]}" up -d --no-build --wait
[ "$(status_of /api/decks)" = 401 ] || fail "the API answered without a login"
[ "$(status_of /login)" = 200 ] || fail "the login page did not load"
"${hosted_stack[@]}" exec -T app dh-web users add admin@example.com --admin
"${hosted_stack[@]}" exec -T app dh-web users list | grep -q admin@example.com || fail "the account was not saved"

echo "smoke test passed"
