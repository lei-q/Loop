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

RUNNER_OUT=${RUNNER_OUT:-$HOME/loop-runner/_work/Loop/Loop/out}
echo "$assets" | while read -r n s; do
  if [ -f "$RUNNER_OUT/$n" ] && [ "$(stat -f %z "$RUNNER_OUT/$n" 2>/dev/null || stat -c %s "$RUNNER_OUT/$n")" = "$s" ]; then
    cp "$RUNNER_OUT/$n" "$D/"
  else
    echo "download $n"
    for t in 1 2 3 4; do gh release download "$TAG" -R $REPO -p "$n" -D "$D" --clobber && break; sleep $((t * 5)); done
  fi
done

# Every file must match the GitHub release byte count before anything goes to Gitee.
echo "$assets" | while read -r n s; do
  l=$(stat -f %z "$D/$n" 2>/dev/null || stat -c %s "$D/$n")
  [ "$l" = "$s" ] || { echo "size mismatch: $n local=$l github=$s" >&2; exit 1; }
done
echo "all $(echo "$assets" | wc -l | tr -d ' ') files match GitHub"

N=$(mktemp "${TMPDIR:-/tmp}/loop-notes.XXXX")
gh release view "$TAG" -R $REPO --json body --jq .body > "$N"

[ -f .env ] && { set -a; . ./.env; set +a; }
[ -n "$LOOP_GITEE_TOKEN" ] || { echo "LOOP_GITEE_TOKEN is not set" >&2; exit 1; }
RELEASE_DIR="$D" RELEASE_NOTES="$N" node scripts/gitee-release.mjs "$TAG" 2>&1 | sed "s/$LOOP_GITEE_TOKEN/***/g"
rm -f "$N"
