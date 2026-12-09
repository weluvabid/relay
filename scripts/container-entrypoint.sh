#!/bin/sh

set -eu

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

case "${RELAY_PROCESS:-api}" in
  api)
    exec pnpm start:api
    ;;
  worker)
    exec pnpm start:worker
    ;;
  *)
    printf 'Unsupported RELAY_PROCESS: %s\n' "$RELAY_PROCESS" >&2
    exit 64
    ;;
esac
