#!/usr/bin/env bash
# Start or stop throwaway PostgreSQL, Redis and SeaweedFS (S3) containers for
# running the contract suite against a local Crawlee Cloud API. They use their own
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
REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"

case "${1:-}" in
  up)
    docker run -d --rm --name "$PREFIX-postgres" -p "127.0.0.1:$PG_PORT:5432" \
      -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=crawlee_contract \
      postgres:16-alpine >/dev/null
    docker run -d --rm --name "$PREFIX-redis" -p "127.0.0.1:$REDIS_PORT:6379" redis:7-alpine >/dev/null
    # The same SeaweedFS image and start script as docker-compose.yml.
    docker run -d --rm --name "$PREFIX-s3" -p "127.0.0.1:$S3_PORT:9000" \
      -e S3_ACCESS_KEY=minioadmin -e S3_SECRET_KEY=minioadmin -e S3_BUCKET=crawlee-contract \
      -v "$REPO_ROOT/docker/seaweedfs/start.sh:/crawlee/seaweedfs.sh:ro" \
      --entrypoint /bin/sh chrislusf/seaweedfs:4.60 /crawlee/seaweedfs.sh >/dev/null
    ready=
    for _ in $(seq 1 60); do
      if docker exec "$PREFIX-postgres" pg_isready -U test >/dev/null 2>&1 &&
        # Signed HEAD of the bucket: S3 is up and the bucket exists.
        docker exec "$PREFIX-s3" sh /crawlee/seaweedfs.sh check; then
        ready=1
        break
      fi
      sleep 1
    done
    if [ -z "$ready" ]; then
      echo "PostgreSQL, Redis or SeaweedFS did not become ready within 60s." >&2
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
    # "$PREFIX-minio" is the S3 container's name before SeaweedFS (#130).
    docker rm -f "$PREFIX-postgres" "$PREFIX-redis" "$PREFIX-s3" "$PREFIX-minio" >/dev/null 2>&1 || true
    ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 64
    ;;
esac
