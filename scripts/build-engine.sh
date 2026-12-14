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
# 只内嵌三份公开资源，保留原始字节供 Ed25519 验签，不包含私钥。
(cd engine && pnpm install --frozen-lockfile >/dev/null && bun build scripts/host/engine-main.ts \
  --compile --target="$BT" --define=__LOOP_ENGINE_COMPILED__=true \
  --asset=./config/constitution.json --asset=./config/constitution.json.sig \
  --asset=./config/constitution.pub --outfile "../$OUT")
echo "built $OUT"

# 验证成功握手，而不是只确认进程能返回 JSON-RPC 错误。
HOST=$(rustc -vV | sed -n 's/host: //p')
if [ "$TRIPLE" != "$HOST" ]; then
  case "$HOST:$TRIPLE" in
    aarch64-apple-darwin:x86_64-apple-darwin)
      if ! arch -x86_64 /usr/bin/true 2>/dev/null; then
        echo "skip smoke test: $TRIPLE cannot run on $HOST (no Rosetta)" >&2
        exit 0
      fi ;;
    *) echo "skip smoke test: $TRIPLE cannot run on $HOST" >&2; exit 0 ;;
  esac
fi
node scripts/smoke-engine.mjs "$OUT"
