#!/usr/bin/env bash
set -euo pipefail

npm run build:extension
npm run check:extension

# Bound Chromium's thread pools on hosted runners with a small CPU quota.
cpus=$(awk '/^Cpus_allowed_list:/ {
  split($2, blocks, ",")
  if (split(blocks[1], first, "-") == 2) {
    print first[1] "-" (first[1] + 1)
  } else if (split(blocks[2], second, "-") > 0) {
    print first[1] "," second[1]
  } else {
    print first[1]
  }
}' /proc/self/status)

timeout --kill-after=10s 180s taskset --cpu-list "$cpus" node scripts/test-extension.mjs
