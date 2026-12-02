#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if [ ! -d "$ROOT/node_modules" ]; then
  echo "[bridge] Installing dependencies..."
  npm install
fi

exec node "$ROOT/src/cli.mjs" "$@"
