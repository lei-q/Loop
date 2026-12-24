#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
target="${1:-}"
if [ -n "$target" ]; then
    cargo build --locked --release -p sma-mcp --target "$target"
    dir="target/$target/release"
else
    cargo build --locked -p sma-mcp
    dir=target/debug
fi
ext=
if [ -f "$dir/sma-mcp.exe" ]; then ext=.exe; fi
cp "$dir/sma-mcp$ext" "sma-mcp/plugin/sma-mcp$ext"
