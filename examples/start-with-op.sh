#!/bin/sh
# Starts the bridge with FEISHU_APP_ID / FEISHU_APP_SECRET injected by 1Password `op run`
# from the 1Password Environment "feishu-bridge". The secrets exist only in the
# bridge process's environment; nothing is written to disk or printed.
set -eu

repo_dir=$(cd "$(dirname "$0")/.." && pwd)

if [ -z "${FEISHU_BRIDGE_OP_ENVIRONMENT:-}" ]; then
  echo "Set FEISHU_BRIDGE_OP_ENVIRONMENT to the ID of the 1Password Environment \"feishu-bridge\"." >&2
  exit 1
fi

# Background jobs (launchd) cannot ask the 1Password app to unlock: point this at
# a file (chmod 600) holding a service account token scoped to that Environment.
if [ -n "${OP_SERVICE_ACCOUNT_TOKEN_FILE:-}" ]; then
  OP_SERVICE_ACCOUNT_TOKEN=$(cat "$OP_SERVICE_ACCOUNT_TOKEN_FILE")
  export OP_SERVICE_ACCOUNT_TOKEN
fi

if [ ! -f "$repo_dir/dist/feishu-bridge.mjs" ]; then
  echo "dist/feishu-bridge.mjs is missing; run \"npm ci && npm run build\" in $repo_dir first." >&2
  exit 1
fi

# Credentials come only from the Environment: drop any inherited from the caller,
# so a missing entry makes the bridge refuse to start instead of using a stale app.
unset FEISHU_APP_ID FEISHU_APP_SECRET

exec op run --environment "$FEISHU_BRIDGE_OP_ENVIRONMENT" -- node "$repo_dir/dist/feishu-bridge.mjs"
