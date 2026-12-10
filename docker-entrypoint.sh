#!/bin/sh
# USE_GO_SHELL=1 runs the Go shell (cmd/server); anything else keeps the
# TypeScript shell (dist/server.js), which remains the instant rollback.
if [ "$USE_GO_SHELL" = "1" ]; then
  exec /usr/local/bin/usenet-go
fi
exec node dist/server.js
