#!/bin/sh
# Where cargo downloads crates from in CI. Run from the repository root, after the Rust toolchain is installed.
#
# .cargo/config.toml points crates.io at the rsproxy.cn mirror: right for development in China, wrong for
# GitHub's hosted runners, which sit outside China and got 504s from the mirror for single crates
# (v0.1.30: Windows arm64 "failed to get successful HTTP response from rsproxy.cn ... 504"). So the
# mirror lines are dropped for this job's checkout and the crates come from crates.io directly.
# Cargo.lock names crates.io as the source and holds the checksums, so either source gives the same crates.
set -u
cfg=.cargo/config.toml
[ -f "$cfg" ] || exit 0
printf '[net]\nretry = 5\n' > "$cfg"
echo "crates from crates.io"
