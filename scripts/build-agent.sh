#!/bin/sh
# Compile the model process (agent/) into a single binary for the Tauri bundle.
# Tauri looks for src-tauri/binaries/loop-agent-<target triple>.
set -e
cd "$(dirname "$0")/.."
TRIPLE=${1:-$(rustc -vV | sed -n 's/host: //p')}
case "$TRIPLE" in
  aarch64-apple-darwin) BT=bun-darwin-arm64 ;;
  x86_64-apple-darwin) BT=bun-darwin-x64 ;;
  x86_64-pc-windows-msvc) BT=bun-windows-x64 ;;
  aarch64-pc-windows-msvc) BT=bun-windows-arm64 ;; # needs Bun >= 1.4
  *) echo "unsupported target $TRIPLE" >&2; exit 1 ;;
esac
EXT=""; [ "${TRIPLE#*windows}" != "$TRIPLE" ] && EXT=".exe"
mkdir -p src-tauri/binaries
OUT="src-tauri/binaries/loop-agent-$TRIPLE$EXT"
(cd agent && bun install --frozen-lockfile >/dev/null && bun build src/main.ts --compile --target="$BT" --outfile "../$OUT")
echo "built $OUT"

# A compile can "succeed" and still produce a binary that dies on start (a stale or partial
# bun install once shipped one: "Ran out of executable memory while allocating 128 bytes").
# Ask it one JSON-RPC question and require an answer, so a broken sidecar never gets bundled.
case "$TRIPLE" in *-windows-*) exit 0 ;; esac   # cross-built Windows binaries cannot run here
HOST=$(rustc -vV 2>/dev/null | sed -n 's/host: //p')
if [ -n "$HOST" ] && [ "$TRIPLE" != "$HOST" ] && ! arch -x86_64 /usr/bin/true 2>/dev/null; then
  echo "skip smoke test: $TRIPLE cannot run on $HOST (no Rosetta)" >&2
  exit 0
fi
if ! printf '{"jsonrpc":"2.0","id":1,"method":"smoke"}\n' | "./$OUT" 2>/dev/null | grep -q '"jsonrpc"'; then
  echo "FAILED: $OUT starts but does not answer JSON-RPC" >&2
  exit 1
fi
echo "ok: $OUT answers JSON-RPC"
