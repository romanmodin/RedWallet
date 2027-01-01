#!/usr/bin/env bash
# Dedicated, disposable API 36 emulator only. No external transaction or proof transport.
set -euo pipefail
test "$GITHUB_ACTIONS" = true
test "$(adb shell getprop ro.kernel.qemu | tr -d '\r')" = 1
test "$(adb shell getprop ro.build.version.sdk | tr -d '\r')" = 36
app=com.romanmodin.redwallet.regtest
installed=$(adb shell pm list packages | tr -d '\r')
if grep -q '^package:com\.romanmodin\.redwallet' <<<"$installed"; then
  echo "Use a fresh emulator with no installed RedWallet package" >&2
  exit 1
fi
source_commit=$(git rev-parse HEAD)
test "$source_commit" = "$XBT_EXPECTED_SOURCE"
verify_source() {
  local changes
  test "$(git rev-parse HEAD)" = "$source_commit"
  changes=$(git status --porcelain=v1 --untracked-files=all --ignore-submodules=none)
  if [ -n "$changes" ]; then
    echo "Android probe requires a clean source checkout" >&2
    exit 1
  fi
}
verify_source
[[ "$GITHUB_RUN_ID" =~ ^[1-9][0-9]*$ && "$GITHUB_RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ]]
test -s "$RUNNER_TEMP/Lndmobile.aar"
out="$RUNNER_TEMP/android-offline-receipt.json"
test ! -e "$out"
tmp=$(mktemp -d)
installed_probe=false
assets=android/app/build/offline-probe/assets
created_assets=false
cleanup() {
  local result=$?
  trap - EXIT
  if [ "$installed_probe" = true ] && ! timeout 15s adb uninstall "$app" >/dev/null 2>&1; then
    echo "Failed to remove disposable probe" >&2
    result=1
  fi
  if [ "$created_assets" = true ]; then
    rm -f "$assets/index.android.bundle" || result=1
    rmdir "$assets" || result=1
  fi
  rm -rf "$tmp" || result=1
  exit "$result"
}
trap cleanup EXIT
# Never consume or delete assets from another run.
mkdir -p "$(dirname "$assets")"
mkdir "$assets"
created_assets=true
node node_modules/react-native/cli.js bundle --platform android --dev false --max-workers 2 \
  --config tests/native/exclusive-send/metro.cjs --entry-file tests/native/exclusive-send/android.js \
  --sourcemap-output "$tmp/probe.map" --bundle-output "$tmp/probe.js"
jq -e '(.sources | any(endswith("exclusive-send/android.js"))) and
  (.sources | any(endswith("exclusive-send/network.js"))) and
  (.sources | any(endswith("exclusive-send/client.js"))) and
  (.sources | any(endswith("standard-hardware-platform.android.ts"))) and
  (.sources | all(contains("node_modules/electrum-client/") or endswith("separation-http.native.ts") | not))' "$tmp/probe.map" >/dev/null
node_modules/hermes-compiler/hermesc/linux64-bin/hermesc -O -emit-binary -out "$assets/index.android.bundle" "$tmp/probe.js"
aapt="$ANDROID_HOME/build-tools/36.0.0/aapt"
for enabled in false true; do
  (cd android && ./gradlew --no-daemon --max-workers=2 :app:assembleDebug \
    "-PxbtRegtestAar=$RUNNER_TEMP/Lndmobile.aar" -PxbtOfflineProbe=true \
    "-PxbtHardwareQualification=$enabled" -PreactNativeArchitectures=x86_64 -PredwalletVersionCode=1)
  apk=android/app/build/outputs/apk/debug/app-debug.apk
  "$aapt" dump badging "$apk" > "$tmp/package.txt"
  grep -Fq "package: name='$app'" "$tmp/package.txt"
  grep -q '^application-debuggable' "$tmp/package.txt"
  "$aapt" dump permissions "$apk" > "$tmp/permissions.txt"
  grep -Fq 'android.permission.CAMERA' "$tmp/permissions.txt"
  if grep -Fq 'android.permission.INTERNET' "$tmp/permissions.txt"; then exit 1; fi
  unzip -p "$apk" assets/index.android.bundle | cmp - "$assets/index.android.bundle"
  # A timed-out install can still commit on the emulator. The package was
  # absent at entry, so cleanup owns this attempt even if adb loses its reply.
  installed_probe=true
  timeout -k 5s 120s adb install "$apk"
  timeout -k 5s 60s adb shell am start -W -n "$app/io.bluewallet.bluewallet.MainActivity"
  ready=false
  for i in {1..120}; do
    if timeout 5s adb exec-out run-as "$app" cat files/exclusive-send.json > "$tmp/$enabled.json" 2>/dev/null &&
      jq -e 'type == "object"' "$tmp/$enabled.json" >/dev/null 2>&1; then
      ready=true
      break
    fi
    if timeout 5s adb shell run-as "$app" test -f cache/exclusive-send-storage-failed >/dev/null 2>&1; then
      echo "Android offline fixture could not store its receipt" >&2
      exit 1
    fi
    sleep 1
  done
  if [ "$ready" != true ]; then
    echo "No complete offline Android receipt in 120 polls (qualification=$enabled)" >&2
    exit 1
  fi
  python3 .github/scripts/verify-android-offline-probe.py "$enabled" "$tmp/$enabled.json"
  sha256sum "$apk" | cut -d' ' -f1 > "$tmp/$enabled.sha"
  timeout 15s adb uninstall "$app"
  installed_probe=false
done
verify_source
test "$(cat "$tmp/false.sha")" != "$(cat "$tmp/true.sha")"
jq -n --arg commit "$source_commit" --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" \
  --arg disabledHash "$(cat "$tmp/false.sha")" --arg enabledHash "$(cat "$tmp/true.sha")" \
  --slurpfile disabled "$tmp/false.json" --slurpfile enabled "$tmp/true.json" \
  '{sourceCommit:$commit,workflowRunId:$run,attempt:$attempt,scope:"regtest debug",transport:"offline fixture",
    disabledAPK:$disabledHash,enabledAPK:$enabledHash,disabled:$disabled[0],enabled:$enabled[0]}' > "$out"
