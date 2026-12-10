#!/usr/bin/env bash
# Boot the built Crawlee Cloud API as a contract-suite target, the same way in
# CI and locally:
#
#   1. run the database migrations,
#   2. start the API (packages/api/dist) in the background with a throwaway
#      admin account,
#   3. log in, create an API key, and write CONTRACT_BASE_URL and
#      CONTRACT_TOKEN to the env file given as $1 (default: $GITHUB_ENV).
#
# Needs DATABASE_URL, REDIS_URL and the S3_* variables (see local-infra.sh or
# the CI services) and a prior `npm run build`. The token is written to the
# env file only, never printed. Stop the API with: kill "$(cat "$CONTRACT_API_PIDFILE")".
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
ENV_FILE="${1:-${GITHUB_ENV:-}}"
if [ -z "$ENV_FILE" ]; then
  echo "usage: $0 <env-file>  (or set GITHUB_ENV)" >&2
  exit 64
fi
PORT="${CONTRACT_API_PORT:-3333}"
LOG="${CONTRACT_API_LOG:-$ROOT/packages/contract-suite/.core-api.log}"
PIDFILE="${CONTRACT_API_PIDFILE:-$ROOT/packages/contract-suite/.core-api.pid}"
ADMIN_EMAIL="contract-admin@example.com"
# Random per boot; only this script ever uses it.
ADMIN_PASSWORD="$(node -e "console.log(require('crypto').randomBytes(18).toString('hex'))")"

API_SECRET="${API_SECRET:-$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")}"
export API_SECRET
export CORS_ORIGINS="${CORS_ORIGINS:-http://localhost:3000}"
export NODE_ENV="${NODE_ENV:-development}"

(cd "$ROOT" && npm run db:migrate --workspace=@crawlee-cloud/api >/dev/null)

PORT="$PORT" ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  nohup node "$ROOT/packages/api/dist/index.js" >"$LOG" 2>&1 &
echo $! >"$PIDFILE"

BASE="http://127.0.0.1:$PORT"
for _ in $(seq 1 60); do
  if curl -sf "$BASE/health" >/dev/null; then break; fi
  if ! kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo "The API exited during startup; last log lines:" >&2
    tail -n 30 "$LOG" >&2
    exit 1
  fi
  sleep 1
done
curl -sf "$BASE/health" >/dev/null

JWT="$(curl -sf -X POST "$BASE/v2/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}" |
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.parse(s).data.token))")"
KEY="$(curl -sf -X POST "$BASE/v2/auth/api-keys" -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $JWT" -d '{"name":"contract-suite"}' |
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.parse(s).data.key))")"

if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$KEY"; fi
umask 077
{
  echo "CONTRACT_BASE_URL=$BASE"
  echo "CONTRACT_TOKEN=$KEY"
} >>"$ENV_FILE"
echo "Crawlee Cloud API is up at $BASE (pid $(cat "$PIDFILE")); target written to $ENV_FILE"
