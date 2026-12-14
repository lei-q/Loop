#!/bin/sh
# Compile the engine (engine/) into a single binary for the Tauri bundle.
# Tauri looks for src-tauri/binaries/loop-engine-<target triple> (externalBin in tauri.conf.json).
#
#   sh scripts/build-engine.sh                 # host triple
#   sh scripts/build-engine.sh <triple>        # cross
#
# The engine is a Node program run as a sidecar; compiling it with bun means the user's machine needs
# neither Node nor the TypeScript sources. Same shape as scripts/build-agent.sh.
set -e
cd "$(dirname "$0")/.."
TRIPLE=${1:-$(rustc -vV | sed -n 's/host: //p')}
case "$TRIPLE" in
  aarch64-apple-darwin) BT=bun-darwin-arm64 ;;
  x86_64-apple-darwin) BT=bun-darwin-x64 ;;
  x86_64-pc-windows-msvc) BT=bun-windows-x64 ;;
  aarch64-pc-windows-msvc) BT=bun-windows-arm64 ;;
  *) echo "unsupported target $TRIPLE" >&2; exit 1 ;;
esac
EXT=""; [ "${TRIPLE#*windows}" != "$TRIPLE" ] && EXT=".exe"
mkdir -p src-tauri/binaries
OUT="src-tauri/binaries/loop-engine-$TRIPLE$EXT"
(cd engine && pnpm install --frozen-lockfile >/dev/null && bun build scripts/host/engine-main.ts --compile --target="$BT" --outfile "../$OUT")
echo "built $OUT"

# A compile can succeed and still produce a binary that dies on start. Ask it one JSON-RPC question
# and require an answer, so a broken sidecar never gets bundled (same guard as build-agent.sh).
case "$TRIPLE" in *-windows-*) exit 0 ;; esac
HOST=$(rustc -vV 2>/dev/null | sed -n 's/host: //p')
if [ -n "$HOST" ] && [ "$TRIPLE" != "$HOST" ] && ! arch -x86_64 /usr/bin/true 2>/dev/null; then
  echo "skip smoke test: $TRIPLE cannot run on $HOST (no Rosetta)" >&2
  exit 0
fi
if ! printf '{"jsonrpc":"2.0","id":1,"method":"engine.hello"}\n' | "./$OUT" 2>/dev/null | grep -q '"jsonrpc"'; then
  echo "FAILED: $OUT starts but does not answer JSON-RPC" >&2
  exit 1
fi
echo "smoke ok: $OUT answers JSON-RPC"
