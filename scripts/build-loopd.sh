#!/bin/sh
set -e
cd "$(dirname "$0")/.."
TRIPLE=${1:-$(rustc -vV | sed -n 's/host: //p')}
EXT=""; case "$TRIPLE" in *windows*) EXT=".exe";; esac
mkdir -p src-tauri/binaries
cargo build --locked --release --target "$TRIPLE" -p loopd
cp "target/$TRIPLE/release/loopd$EXT" "src-tauri/binaries/loopd-$TRIPLE$EXT"
echo "built src-tauri/binaries/loopd-$TRIPLE$EXT"
