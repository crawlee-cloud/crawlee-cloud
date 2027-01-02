#!/bin/sh
# Bundled S3 storage for Crawlee Cloud: SeaweedFS (chrislusf/seaweedfs) with
# its S3 gateway on :9000, keys taken from the environment and the bucket
# created at startup. Used by docker-compose.yml, docker-compose.dev.yml,
# deploy/vps/docker-compose.prod.yml and CI (mounted into the official image),
# and by docker/Dockerfile.seaweedfs for the Render and Railway templates.
#
#   start.sh          start SeaweedFS, then create the bucket (PID 1)
#   start.sh check    exit 0 only if S3 answers and the bucket exists
#                     (the healthcheck; signed with the same keys)
#
# Environment:
#   S3_ACCESS_KEY, S3_SECRET_KEY  required; the only S3 identity (admin). Read
#                                 on every start, so changing them takes effect
#                                 on the next restart and the old keys stop working.
#   S3_BUCKET                     bucket to create (default crawlee-cloud)
#
# Only the S3 gateway listens on the network. The master, volume and filer
# servers bind to 127.0.0.1: the filer HTTP API has no authentication, and
# Actor containers share the Docker network with this service.
set -eu

: "${S3_ACCESS_KEY:?S3_ACCESS_KEY must be set}"
: "${S3_SECRET_KEY:?S3_SECRET_KEY must be set}"
BUCKET="${S3_BUCKET:-crawlee-cloud}"
S3_URL="http://127.0.0.1:9000"

# Signed S3 request with the configured keys. The keys go to curl on stdin,
# so they do not show up in the process list.
s3() {
  printf 'user = "%s:%s"\n' "$S3_ACCESS_KEY" "$S3_SECRET_KEY" |
    curl -K - -s -o /dev/null -w '%{http_code}' --max-time 4 \
      --aws-sigv4 'aws:amz:us-east-1:s3' "$@"
}

if [ "${1:-}" = "check" ]; then
  [ "$(s3 -I "$S3_URL/$BUCKET")" = "200" ]
  exit
fi

# SeaweedFS creates an admin identity from these (no identities file needed).
export AWS_ACCESS_KEY_ID="$S3_ACCESS_KEY"
export AWS_SECRET_ACCESS_KEY="$S3_SECRET_KEY"

# The image's entrypoint fixes /data ownership, drops to the seaweed user and
# adds -dir=/data -volume.max=0 (volume slots sized from the free disk).
# 256 MB volumes instead of the image's 1024 give four times the slots: a
# bucket grows up to 7 volumes at once (plus SeaweedFS's own metadata), and once
# the slots run out writes fail with "No writable volumes". On a 10 GB disk that
# is about 40 slots instead of 10. Extra arguments are passed on to `weed server`
# (a repeated flag wins over the one here).
/entrypoint.sh server \
  -ip=127.0.0.1 -ip.bind=127.0.0.1 \
  -s3 -s3.port=9000 -s3.ip.bind=0.0.0.0 \
  -s3.port.iceberg=0 -s3.port.lance=0 \
  -master.volumeSizeLimitMB=256 \
  -master.telemetry=false -volume.preStopSeconds=1 \
  "$@" &
pid=$!

# Forward docker stop to SeaweedFS; this shell is PID 1.
trap 'kill -TERM "$pid" 2>/dev/null' TERM INT

# Create the bucket once S3 is up: 200 when created, 409 when it already exists.
created=
while kill -0 "$pid" 2>/dev/null; do
  code=$(s3 -X PUT "$S3_URL/$BUCKET" || true)
  case "$code" in
    200 | 409)
      created=1
      break
      ;;
  esac
  sleep 1
done
if [ -n "$created" ]; then
  echo "crawlee-cloud: S3 bucket $BUCKET is ready on :9000"
fi

set +e
wait "$pid"
rc=$?
# A trapped signal interrupts `wait`; wait again for SeaweedFS to exit.
while kill -0 "$pid" 2>/dev/null; do
  wait "$pid"
  rc=$?
done
exit "$rc"
