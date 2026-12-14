#!/bin/sh
# Stamp a release version on every file that carries one:   sh scripts/bump-version.sh 0.1.34   (v0.1.34 works too)
#
# Do it in the commit the tag points at, so that a checkout of the tag says what the build is called (CI takes the
# version from the tag name; everything built from a branch reads it from these files). Release steps: doc/RELEASE.md.
#
# Changes: Cargo.toml ([workspace.package], which every crate inherits), package.json, agent/package.json, engine/package.json,
# src-tauri/tauri.conf.json, mobile/src-tauri/tauri.conf.json, and the workspace crates' own entries in Cargo.lock
# (no dependency moves). It does not commit.
set -e
V=${1:?usage: bump-version.sh X.Y.Z}
V=${V#v}
case $V in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "not a version: $V (want X.Y.Z)" >&2; exit 1 ;;
esac
cd "$(dirname "$0")/.."

node -e '
const fs = require("fs");
const v = process.argv[1];
const stamp = (file, re) => {
  const text = fs.readFileSync(file, "utf8");
  if (!re.test(text)) throw new Error(file + ": no version found");
  fs.writeFileSync(file, text.replace(re, (_, head, tail) => head + v + tail));
};
// The first "version" in these is the app'"'"'s own.
for (const f of ["package.json", "agent/package.json", "engine/package.json", "src-tauri/tauri.conf.json", "mobile/src-tauri/tauri.conf.json"]) {
  stamp(f, /("version"\s*:\s*")[^"]*(")/);
}
stamp("Cargo.toml", /(\[workspace\.package\][^\[]*?\nversion\s*=\s*")[^"]*(")/);
' "$V"

# Cargo.lock holds the workspace crates' versions too; this moves those and nothing else.
cargo update --workspace --offline >/dev/null 2>&1 || cargo update --workspace

git --no-pager diff --stat -- Cargo.toml Cargo.lock package.json agent/package.json engine/package.json src-tauri/tauri.conf.json mobile/src-tauri/tauri.conf.json
echo "version is now $V"
