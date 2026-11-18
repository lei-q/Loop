#!/bin/sh
# 7-day unattended run (MVP §5 稳定性). Runs the orchestrator headless with the account's normal
# jobs and writes a health report every 6 hours to soak/.
#   sh scripts/soak.sh <db> [days]
# Stop with Ctrl-C. Requires: phones connected, models set in ~/.loop/settings.json (Loop 设置), ADBKeyboard on each phone.
set -e
cd "$(dirname "$0")/.."
DB=${1:?usage: soak.sh <db> [days]}
DAYS=${2:-7}
mkdir -p soak
cargo build -q --release -p loopd
END=$(( $(date +%s) + DAYS * 86400 ))
( while [ "$(date +%s)" -lt "$END" ]; do
    sleep 21600
    ./target/release/loopd health 1 --db "$DB" > "soak/health-$(date +%Y%m%d-%H%M).txt" 2>&1 || true
    ./target/release/loopd today --db "$DB" >> "soak/health-$(date +%Y%m%d-%H%M).txt" 2>&1 || true
  done ) &
REPORTER=$!
trap 'kill $REPORTER 2>/dev/null' EXIT
# serve reads stdin for take/give; keep it open but idle.
tail -f /dev/null | ./target/release/loopd serve --db "$DB" --agent "bun agent/src/main.ts" 2>&1 | tee -a "soak/serve-$(date +%Y%m%d).log"
