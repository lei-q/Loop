#!/bin/sh
# Builds crates/loop-device/assets/loop-reader.jar: the program the phone runs to read its screen
# (crates/loop-device/reader/src/com/loop/reader/Reader.java). The jar is checked in and compiled into the app
# (include_bytes!), so building Loop needs no Android SDK; only changing Reader.java needs this.
#
#   sh scripts/build-reader.sh
#
# Needs a JDK (17 is fine) and an Android SDK with a platform (android.jar) and build-tools (d8).
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/crates/loop-device/reader/src"
OUT="$ROOT/crates/loop-device/assets/loop-reader.jar"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"

# The newest platform and build-tools there are: the program only uses API that is old, and reaches the rest by reflection.
ANDROID_JAR="$(ls -d "$SDK"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -1)"
D8="$(ls -d "$SDK"/build-tools/*/d8 2>/dev/null | sort -V | tail -1)"
[ -n "$ANDROID_JAR" ] && [ -n "$D8" ] || { echo "need an Android SDK with a platform and build-tools (looked in $SDK)" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/classes" "$ROOT/crates/loop-device/assets"

javac -encoding UTF-8 --release 8 -Xlint:-options -cp "$ANDROID_JAR" -d "$TMP/classes" $(find "$SRC" -name '*.java')
# d8 wants the classes, and --min-api low enough for any phone Loop talks to.
"$D8" --min-api 24 --lib "$ANDROID_JAR" --output "$TMP" $(find "$TMP/classes" -name '*.class')
# A fixed timestamp, so the same source gives the same jar.
(cd "$TMP" && touch -t 202001010000 classes.dex && zip -q -X -9 loop-reader.jar classes.dex)
cp "$TMP/loop-reader.jar" "$OUT"
echo "built $OUT ($(wc -c < "$OUT") bytes, $ANDROID_JAR)"

# Album helper is separate so previewing media never starts the screen reader.
javac -encoding UTF-8 --release 8 -cp "$ANDROID_JAR" -d "$TMP" "$ROOT/crates/loop-device/reader/Album.java"
"$D8" --min-api 24 --lib "$ANDROID_JAR" --output "$TMP" "$TMP/Album.class"
(cd "$TMP" && touch -t 202001010000 classes.dex && zip -q -X -9 loop-album.jar classes.dex)
cp "$TMP/loop-album.jar" "$ROOT/crates/loop-device/assets/"

# Independent orientation listener for the optional recording camera.
javac -encoding UTF-8 --release 8 -cp "$ANDROID_JAR" -d "$TMP" "$ROOT/crates/loop-device/reader/CameraAngle.java"
"$D8" --min-api 31 --lib "$ANDROID_JAR" --output "$TMP" "$TMP/CameraAngle.class"
(cd "$TMP" && touch -t 202001010000 classes.dex && zip -q -X -9 loop-angle.jar classes.dex)
cp "$TMP/loop-angle.jar" "$ROOT/crates/loop-device/assets/"
