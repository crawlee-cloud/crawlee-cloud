#!/bin/sh
# Entrypoint of the API image (docker/Dockerfile.api).
#
# Runs the database migrations, then starts the server, so a plain
# `docker run` of the image needs no separate migrate step. The schema is
# idempotent (IF NOT EXISTS), so this is safe on every start; if the
# migration fails, the container exits with its status instead of starting an
# API against an old schema.
#
# Migrations run only for the image's default command (the API server). Any
# other command (`docker run <image> sh`, a one-off script, the migration
# itself) runs as given. Set MIGRATE_ON_START=false to skip them, e.g. when
# several replicas start at once and the migration runs as its own job.
set -e

if [ "$1" = "node" ] && [ "$2" = "packages/api/dist/index.js" ]; then
  case "${MIGRATE_ON_START:-true}" in
    false | FALSE | False | 0 | no | off)
      echo "[entrypoint] MIGRATE_ON_START=${MIGRATE_ON_START}: skipping database migrations"
      ;;
    *)
      node packages/api/dist/db/migrate.js
      ;;
  esac
fi

# exec: node becomes PID 1, so `docker stop` reaches the API's graceful shutdown.
exec "$@"
