#!/usr/bin/env bash
set -euo pipefail

scratch="$(mktemp -d "${RUNNER_TEMP:-/tmp}/goblin-apk-test.XXXXXX")"
if command -v trash >/dev/null; then
    trap 'trash "$scratch"' EXIT
fi
fixture="$scratch/firebase-fixture.json"
cat > "$fixture" <<'JSON'
{
  "project_info": { "project_number": "1234567890", "project_id": "fixture-only" },
  "client": [{
    "client_info": {
      "mobilesdk_app_id": "1:1234567890:android:aaaaaaaaaaaaaaaa",
      "android_client_info": { "package_name": "dev.bermudi.little_goblin" }
    },
    "api_key": [{ "current_key": "fixture-only-not-an-api-key" }]
  }],
  "configuration_version": "1"
}
JSON

cd "$(dirname "$0")"
aapt2="${ANDROID_HOME:?}/build-tools/37.0.0/aapt2"
apk=android/app/build/outputs/apk/debug/app-debug.apk
env -u GOBLIN_ANDROID_GOOGLE_SERVICES_FILE bash build.sh
"$aapt2" dump resources "$apk" > "$scratch/resources"
if grep -q 'string/google_app_id' "$scratch/resources"; then
    echo "The default APK unexpectedly contains Firebase configuration" >&2
    exit 1
fi
GOBLIN_ANDROID_GOOGLE_SERVICES_FILE="$fixture" bash build.sh
"$aapt2" dump resources "$apk" > "$scratch/resources"
grep '1:1234567890:android:aaaaaaaaaaaaaaaa' "$scratch/resources"
cd android
GOBLIN_ANDROID_GOOGLE_SERVICES_FILE="$fixture" ./gradlew testDebugUnitTest
