#!/bin/sh
# Start redis + cap standalone, detached, and wait until healthy.
# Everything is idempotent: safe to call before every matrix phase.
# Binds 127.0.0.1 by default (SERVER_HOSTNAME overrides) and requires
# ADMIN_KEY: there is no default admin key.
set -e
LAB=$(dirname "$0")
PORT=${PORT:-3010}
: "${ADMIN_KEY:?set ADMIN_KEY to your instance admin key}"
BUN=${BUN:-$(command -v bun || true)}
if [ -z "$BUN" ]; then
  echo "bun not found in PATH (set BUN=/path/to/bun)" >&2
  exit 1
fi

if ! redis-cli ping >/dev/null 2>&1; then
  redis-server --port 6379 --save '' --appendonly no --daemonize yes
  echo $$ > /tmp/cap-lab-redis-started
  sleep 2
fi

if ! curl -sf -m 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  CAP_DIR=${CAP_DIR:-$LAB/../cap/standalone}
  cd "$CAP_DIR"
  ADMIN_KEY=$ADMIN_KEY \
  REDIS_URL=${REDIS_URL:-redis://127.0.0.1:6379} \
  SERVER_PORT=$PORT \
  SERVER_HOSTNAME=${SERVER_HOSTNAME:-127.0.0.1} \
  ENABLE_ASSETS_SERVER=true \
  setsid nohup "$BUN" run ./src/index.js > /tmp/cap.log 2>&1 < /dev/null &
  echo $! > /tmp/cap-lab-cap.pid
fi

i=0
while [ $i -lt 40 ]; do
  if curl -sf -m 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "lab up on $PORT"
    exit 0
  fi
  i=$((i + 1))
  sleep 1
done
echo "lab failed to start" >&2
tail -5 /tmp/cap.log >&2
exit 1
