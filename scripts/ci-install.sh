#!/usr/bin/env bash
set -euo pipefail

for attempt in 1 2 3; do
  if npm ci --ignore-scripts --include=dev --include=optional --cache .npm-cache --prefer-offline &&
    node scripts/check-toolchain.ts; then
    exit 0
  fi
  if [[ "$attempt" == 3 ]]; then exit 1; fi
  printf 'Dependency installation or native toolchain validation failed (attempt %s/3). Retrying in 5 seconds.\n' "$attempt" >&2
  sleep 5
done
