#!/bin/sh
# Where cargo downloads crates from in CI. Run from the repository root, after the Rust toolchain is installed.
#
# .cargo/config.toml points crates.io at the rsproxy.cn mirror: right for our own machines in China,
# wrong for GitHub's hosted runners, which sit outside China and got 504s from the mirror for single
# crates (v0.1.30: Windows arm64 "failed to get successful HTTP response from rsproxy.cn ... 504").
#   hosted runner → crates.io directly (the mirror line is dropped for this job's checkout).
#   our own machine → the mirror, and when it cannot deliver the crates, crates.io.
# Cargo.lock names crates.io as the source and holds the checksums, so either source gives the same crates.
set -u
cfg=.cargo/config.toml
[ -f "$cfg" ] || exit 0

official() {
  printf '[net]\nretry = 5\n' > "$cfg"
  echo "crates from crates.io"
}

if [ "${RUNNER_ENVIRONMENT:-}" = "github-hosted" ]; then
  official
  exit 0
fi

# Fetch every crate the workspace needs now: the build steps then find them in the cache, whichever source is used.
if cargo fetch --locked 2> "${RUNNER_TEMP:-/tmp}/cargo-fetch.log"; then
  echo "crates from the mirror"
else
  tail -n 5 "${RUNNER_TEMP:-/tmp}/cargo-fetch.log"
  echo "::warning::the crate mirror failed: using crates.io for this job"
  official
  cargo fetch --locked
fi
