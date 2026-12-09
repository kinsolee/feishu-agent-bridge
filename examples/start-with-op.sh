#!/bin/sh
# Starts the bridge with FEISHU_APP_ID / FEISHU_APP_SECRET injected by 1Password `op run`,
# from exactly one of:
#   FEISHU_BRIDGE_OP_ENV_FILE     an env file whose values are op:// references to 1Password items (default)
#   FEISHU_BRIDGE_OP_ENVIRONMENT  the ID of the 1Password Environment "feishu-bridge"
# The secrets exist only in the bridge process's environment; nothing is written to disk or printed.
set -eu

repo_dir=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  cat >&2 <<'EOF'
Set exactly one of:
  FEISHU_BRIDGE_OP_ENV_FILE     path to an env file holding only op:// references, e.g.
                                FEISHU_APP_ID=op://<Vault>/<item>/<field>
  FEISHU_BRIDGE_OP_ENVIRONMENT  ID of the 1Password Environment "feishu-bridge"
EOF
}

op_environment=${FEISHU_BRIDGE_OP_ENVIRONMENT:-}
op_env_file=${FEISHU_BRIDGE_OP_ENV_FILE:-}

if [ -n "$op_environment" ] && [ -n "$op_env_file" ]; then
  echo "Both FEISHU_BRIDGE_OP_ENVIRONMENT and FEISHU_BRIDGE_OP_ENV_FILE are set; unset one so the credential source is unambiguous." >&2
  usage
  exit 1
fi

if [ -n "$op_environment" ]; then
  set -- --environment "$op_environment"
elif [ -n "$op_env_file" ]; then
  if [ ! -f "$op_env_file" ]; then
    echo "FEISHU_BRIDGE_OP_ENV_FILE points to $op_env_file, which does not exist or is not a regular file." >&2
    exit 1
  fi
  if [ ! -r "$op_env_file" ]; then
    echo "FEISHU_BRIDGE_OP_ENV_FILE points to $op_env_file, which this user cannot read." >&2
    exit 1
  fi
  set -- --env-file "$op_env_file"
else
  echo "No 1Password credential source is set." >&2
  usage
  exit 1
fi

# Background jobs (launchd) cannot ask the 1Password app to unlock: point this at
# a file (chmod 600) holding a service account token that can read the source above.
if [ -n "${OP_SERVICE_ACCOUNT_TOKEN_FILE:-}" ]; then
  OP_SERVICE_ACCOUNT_TOKEN=$(cat "$OP_SERVICE_ACCOUNT_TOKEN_FILE")
  export OP_SERVICE_ACCOUNT_TOKEN
fi

if [ ! -f "$repo_dir/dist/feishu-bridge.mjs" ]; then
  echo "dist/feishu-bridge.mjs is missing; run \"npm ci && npm run build\" in $repo_dir first." >&2
  exit 1
fi

# Credentials come only from 1Password: drop any inherited from the caller,
# so a missing entry makes the bridge refuse to start instead of using a stale app.
unset FEISHU_APP_ID FEISHU_APP_SECRET

exec op run "$@" -- node "$repo_dir/dist/feishu-bridge.mjs"
