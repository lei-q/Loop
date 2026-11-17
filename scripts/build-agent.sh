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
(cd agent && bun install --frozen-lockfile >/dev/null && bun build src/main.ts --compile --target="$BT" --outfile "../src-tauri/binaries/loop-agent-$TRIPLE$EXT")
echo "built src-tauri/binaries/loop-agent-$TRIPLE$EXT"
