#!/bin/sh
# The local gate before a push: the release scan first, then the checkpoint gate, which runs in agents/mongodbot and
# needs Docker. A root package.json script cannot hold this: the root scripts only forward to workspace packages.
set -eu
cd "$(dirname "$0")/.."
node scripts/release-scan.mjs
pnpm --filter mongodbot test:gate
