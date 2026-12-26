#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$PROJECT_DIR/.." && pwd)"
SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"

if [[ -z "$SDK_ROOT" ]]; then
  echo "ANDROID_HOME or ANDROID_SDK_ROOT must be set" >&2
  exit 1
fi

BUILD_TOOLS_DIR="$SDK_ROOT/build-tools/35.0.1"
ANDROID_JAR="$SDK_ROOT/platforms/android-35/android.jar"
AAPT2="$BUILD_TOOLS_DIR/aapt2"
ZIPALIGN="$BUILD_TOOLS_DIR/zipalign"
D8="$BUILD_TOOLS_DIR/d8"
APKSIGNER="$BUILD_TOOLS_DIR/apksigner"

if [[ ! -x "$AAPT2" || ! -f "$ANDROID_JAR" ]]; then
  echo "Android build-tools/35.0.1 or platforms/android-35 missing under $SDK_ROOT" >&2
  exit 1
fi

BUILD_DIR="$PROJECT_DIR/build"
GEN_DIR="$BUILD_DIR/gen"
CLASSES_DIR="$BUILD_DIR/classes"
DEX_DIR="$BUILD_DIR/dex"
RES_DIR="$PROJECT_DIR/res"
SRC_DIR="$PROJECT_DIR/src"
MANIFEST="$PROJECT_DIR/AndroidManifest.xml"
RES_ZIP="$BUILD_DIR/compiled_res.zip"
UNALIGNED_APK="$BUILD_DIR/unaligned.apk"
ALIGNED_APK="$BUILD_DIR/aligned.apk"

rm -rf "$BUILD_DIR"
mkdir -p "$GEN_DIR" "$CLASSES_DIR" "$DEX_DIR"

"$AAPT2" compile --dir "$RES_DIR" -o "$RES_ZIP"
"$AAPT2" link -I "$ANDROID_JAR" --manifest "$MANIFEST" --java "$GEN_DIR" -o "$UNALIGNED_APK" "$RES_ZIP"

JAVA_FILES=()
while IFS= read -r f; do
  JAVA_FILES+=("$f")
done < <(find "$GEN_DIR" "$SRC_DIR" -name '*.java' | sort)
javac -encoding UTF-8 -source 1.8 -target 1.8 -Xlint:-options -classpath "$ANDROID_JAR" -d "$CLASSES_DIR" "${JAVA_FILES[@]}"

CLASS_FILES=()
while IFS= read -r f; do
  CLASS_FILES+=("$f")
done < <(find "$CLASSES_DIR" -name '*.class' | sort)
"$D8" --release --min-api 21 --lib "$ANDROID_JAR" --output "$DEX_DIR" "${CLASS_FILES[@]}"

(
  cd "$DEX_DIR"
  jar uf "$UNALIGNED_APK" classes.dex
)

"$ZIPALIGN" -p -f 4 "$UNALIGNED_APK" "$ALIGNED_APK"

KEYSTORE_PATH="${ANDROID_KEYSTORE_PATH:-}"
KEY_ALIAS="${ANDROID_KEYSTORE_ALIAS:-}"
KEYSTORE_PASS="${ANDROID_KEYSTORE_PASS:-}"
KEY_PASS="${ANDROID_KEY_PASS:-}"

if [[ -z "$KEYSTORE_PATH" || ! -f "$KEYSTORE_PATH" || -z "$KEY_ALIAS" || -z "$KEYSTORE_PASS" || -z "$KEY_PASS" ]]; then
  if [[ "${GITHUB_REF:-}" == refs/tags/tv-v* || "${REQUIRE_RELEASE_SIGNING:-0}" == "1" ]]; then
    echo "Error: Release keystore secrets are required for release builds." >&2
    exit 1
  fi
  echo "Signing with ephemeral debug keystore (release secrets not configured)"
  KEYSTORE_PATH="$BUILD_DIR/debug.keystore"
  KEY_ALIAS="androiddebugkey"
  KEYSTORE_PASS="android"
  KEY_PASS="android"
  keytool -genkeypair -keystore "$KEYSTORE_PATH" -alias "$KEY_ALIAS" \
    -keyalg RSA -keysize 2048 -validity 3650 \
    -storepass "$KEYSTORE_PASS" -keypass "$KEY_PASS" \
    -dname "CN=Android Debug,O=Android,C=US"
fi

FINAL_APK="$BUILD_DIR/101movies-tv.apk"
export ANDROID_KEYSTORE_PASS="$KEYSTORE_PASS"
export ANDROID_KEY_PASS="$KEY_PASS"
"$APKSIGNER" sign \
  --ks "$KEYSTORE_PATH" \
  --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "env:ANDROID_KEYSTORE_PASS" \
  --key-pass "env:ANDROID_KEY_PASS" \
  --out "$FINAL_APK" \
  "$ALIGNED_APK"

"$APKSIGNER" verify --verbose "$FINAL_APK"
ls -lh "$FINAL_APK"
