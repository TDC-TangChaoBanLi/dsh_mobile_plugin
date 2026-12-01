#!/usr/bin/env bash
# Verify the DSH plugin without touching the running GUI or the container DSH.
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
node --test test/*.test.mjs

echo
echo "Plugin tests passed."
