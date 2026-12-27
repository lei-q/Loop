#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
target="${1:-}"
# Packaging must check the reviewed skill references without rewriting them.
UPDATE_SMA_REFERENCES=0 cargo test --locked -p sma-mcp --lib skill_references_match_chat_catalog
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
