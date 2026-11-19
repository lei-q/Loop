#!/bin/sh
# Copy a published GitHub release (lei-q/loop-releases) to Gitee (callfans/loop-releases), from
# this Mac:   sh scripts/gitee-sync.sh v0.1.8
#
# Gitee's own pipeline cannot do it (it never injects the token variable), and GitHub's runners
# reach Gitee at ~10 KB/s. So: the mac files come straight from the self-hosted runner's output
# (it built them), anything else is downloaded with gh, every file is checked against the GitHub
# release's sizes, and scripts/gitee-release.mjs uploads them and points Gitee's latest.json at
# them. Needs LOOP_GITEE_TOKEN (in .env or the environment) and a gh login.
set -e
TAG=${1:?usage: gitee-sync.sh vX.Y.Z}
REPO=lei-q/loop-releases
cd "$(dirname "$0")/.."
D=$(mktemp -d "${TMPDIR:-/tmp}/loop-gitee-$TAG.XXXX")
trap 'rm -rf "$D"' EXIT

assets=$(gh release view "$TAG" -R $REPO --json assets --jq '.assets[] | "\(.name) \(.size)"')
[ -n "$assets" ] || { echo "no assets on $REPO $TAG" >&2; exit 1; }

size() { stat -f %z "$1" 2>/dev/null || stat -c %s "$1" 2>/dev/null || echo 0; }   # 0 when missing (set -e)
# Where a file may already be, in order:
#   ~/loop-release/<tag>  the release workflow's macOS job keeps its output there (outside the
#                         runner workspace, which the next job's checkout wipes)
#   the runner workspace  out/ of the last job, if nothing ran since
#   build artifacts       of the Release run, from GitHub's blob storage: much faster from here
#                         than release downloads (~11 KB/s, hours for the Windows installers)
KEEP=${KEEP:-$HOME/loop-release/$TAG}
RUNNER_OUT=${RUNNER_OUT:-$HOME/loop-runner/_work/Loop/Loop/out}
# Downloaded artifacts are kept next to the runner's copy, not in $D: a download that breaks
# (the cross-border link resets) can be resumed by running the script again.
ART="$KEEP/.artifacts"
local_copy() {   # name size -> path of a local copy with that size, if any (always exits 0: set -e)
  for f in "$KEEP/$1" "$RUNNER_OUT/$1" "$ART"/*/"$1"; do
    if [ -f "$f" ] && [ "$(size "$f")" = "$2" ]; then echo "$f"; return 0; fi
  done
  return 0
}
# Release-run artifact (see release.yml's matrix names) for each asset with no local copy.
missing_artifacts() {
  while read -r n s; do
    [ -n "$(local_copy "$n" "$s")" ] && continue
    case "$n" in
      *windows-x86_64* | *windows_x64*) echo "Loop-Windows x64" ;;
      *windows-aarch64* | *windows_arm64*) echo "Loop-Windows arm64" ;;
      *darwin* | *macos*) echo "Loop-macOS" ;;
    esac
  done
}
want=$(echo "$assets" | missing_artifacts | sort -u)
if [ -n "$want" ]; then
  run=$(gh run list -R lei-q/Loop --workflow release.yml --branch "$TAG" --json databaseId,conclusion \
    --jq '[.[] | select(.conclusion == "success")][0].databaseId // empty')
  if [ -n "$run" ]; then
    # One download per artifact, in parallel: the cross-border link is slow per connection.
    # (wait must run in the same subshell as the loop that started the jobs.)
    echo "$want" | {
      while read -r a; do
        echo "fetching artifact \"$a\" of run $run"
        ( for t in 1 2 3; do rm -rf "$ART/$a"; gh run download "$run" -R lei-q/Loop -D "$ART/$a" -n "$a" && exit 0; sleep $((t * 10)); done
          echo "artifact \"$a\" failed, its files fall back to release downloads" ) &
      done
      wait
    }
  fi
fi

echo "$assets" | while read -r n s; do
  hit=$(local_copy "$n" "$s")
  if [ -n "$hit" ]; then
    cp "$hit" "$D/"
  else
    echo "download $n"
    for t in 1 2 3 4; do gh release download "$TAG" -R $REPO -p "$n" -D "$D" --clobber && break; sleep $((t * 5)); done
  fi
done

# Every file must match the GitHub release byte count before anything goes to Gitee.
echo "$assets" | while read -r n s; do
  l=$(size "$D/$n")
  [ "$l" = "$s" ] || { echo "size mismatch: $n local=$l github=$s" >&2; exit 1; }
done
echo "all $(echo "$assets" | wc -l | tr -d ' ') files match GitHub"

N=$(mktemp "${TMPDIR:-/tmp}/loop-notes.XXXX")
gh release view "$TAG" -R $REPO --json body --jq .body > "$N"

[ -f .env ] && { set -a; . ./.env; set +a; }
[ -n "$LOOP_GITEE_TOKEN" ] || { echo "LOOP_GITEE_TOKEN is not set" >&2; exit 1; }
RELEASE_DIR="$D" RELEASE_NOTES="$N" node scripts/gitee-release.mjs "$TAG" 2>&1 | sed "s/$LOOP_GITEE_TOKEN/***/g"
rm -f "$N"
