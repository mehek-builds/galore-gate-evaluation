#!/bin/sh
# Starts the local Galore server with practice accounts and a simulated broker, then serves its MCP tools over stdio.
set -e
STATE="${GALORE_STATE:-/tmp/galore-state}"
node dist/evaluation/cli.js serve --state "$STATE" >/tmp/galore-serve.log 2>&1 &
i=0
until [ -f "$STATE/agent.json" ]; do
  i=$((i+1)); [ "$i" -gt 150 ] && { cat /tmp/galore-serve.log >&2; exit 1; }
  sleep 0.2
done
exec node dist/evaluation/cli.js agent --state "$STATE"
