#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")" && pwd)"
cd "$root"

bun install --frozen-lockfile
bunx cap sync android

cd android
./gradlew assembleDebug

echo "APK: $root/android/app/build/outputs/apk/debug/app-debug.apk"
