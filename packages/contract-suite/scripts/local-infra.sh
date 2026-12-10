#!/usr/bin/env bash
# Start or stop throwaway PostgreSQL, Redis and MinIO containers for running
# the contract suite against a local Crawlee Cloud API. They use their own
# container names and non-default ports, so they do not collide with the dev
# compose stack (docker-compose.dev.yml) or other local databases.
#
#   packages/contract-suite/scripts/local-infra.sh up     # prints the env to export
#   packages/contract-suite/scripts/local-infra.sh down
set -euo pipefail

PREFIX="${CONTRACT_INFRA_PREFIX:-crawlee-contract}"
PG_PORT="${CONTRACT_PG_PORT:-55432}"
REDIS_PORT="${CONTRACT_REDIS_PORT:-56379}"
S3_PORT="${CONTRACT_S3_PORT:-59000}"

case "${1:-}" in
  up)
    docker run -d --rm --name "$PREFIX-postgres" -p "127.0.0.1:$PG_PORT:5432" \
      -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=crawlee_contract \
      postgres:16-alpine >/dev/null
    docker run -d --rm --name "$PREFIX-redis" -p "127.0.0.1:$REDIS_PORT:6379" redis:7-alpine >/dev/null
    docker run -d --rm --name "$PREFIX-minio" -p "127.0.0.1:$S3_PORT:9000" \
      -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin \
      -e MINIO_DEFAULT_BUCKETS=crawlee-contract \
      bitnamilegacy/minio:2025.7.23-debian-12-r5 >/dev/null
    ready=
    for _ in $(seq 1 60); do
      if docker exec "$PREFIX-postgres" pg_isready -U test >/dev/null 2>&1 &&
        curl -sf "http://127.0.0.1:$S3_PORT/minio/health/live" >/dev/null &&
        # The bucket is created after MinIO reports live: 403 means it exists.
        [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$S3_PORT/crawlee-contract")" = "403" ]; then
        ready=1
        break
      fi
      sleep 1
    done
    if [ -z "$ready" ]; then
      echo "PostgreSQL, Redis or MinIO did not become ready within 60s." >&2
      exit 1
    fi
    cat <<ENV
export DATABASE_URL=postgresql://test:test@127.0.0.1:$PG_PORT/crawlee_contract
export REDIS_URL=redis://127.0.0.1:$REDIS_PORT
export S3_ENDPOINT=http://127.0.0.1:$S3_PORT
export S3_ACCESS_KEY=minioadmin
export S3_SECRET_KEY=minioadmin
export S3_BUCKET=crawlee-contract
export S3_REGION=us-east-1
export S3_FORCE_PATH_STYLE=true
ENV
    ;;
  down)
    docker rm -f "$PREFIX-postgres" "$PREFIX-redis" "$PREFIX-minio" >/dev/null 2>&1 || true
    ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 64
    ;;
esac
