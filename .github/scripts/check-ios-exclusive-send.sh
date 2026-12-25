#!/usr/bin/env bash
set -euo pipefail
rm -f ios-exclusive-send.json
# The probe runs in a copy of the selected protected simulator product, on a fresh iPhone.
temp=$(mktemp -d)
app="$temp/BlueWallet.app"
ditto ios/build/Build/Products/Release-iphonesimulator/BlueWallet.app "$app"
test "$(/usr/libexec/PlistBuddy -c 'Print :DTPlatformName' "$app/Info.plist")" = iphonesimulator
scope=${REDWALLET_SIGNING_SCOPE:?Expected protected simulator scope}
public_capability=${REDWALLET_PUBLIC_PROTECTED_HARDWARE:-disabled}
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  [[ "${GITHUB_RUN_ID:-}" =~ ^[1-9][0-9]*$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]*$ ]]
fi
case "$scope:$public_capability" in
  internal-testing:disabled|standard:enabled) ;;
  *) echo 'Invalid protected simulator selection' >&2; exit 1 ;;
esac
test "$(/usr/libexec/PlistBuddy -c 'Print :RedWalletKeystoneScope' "$app/Info.plist")" = "$scope"
test "$(/usr/libexec/PlistBuddy -c 'Print :RedWalletPublicProtectedHardware' "$app/Info.plist")" = "$public_capability"
test "$(/usr/libexec/PlistBuddy -c 'Print :RedWalletQualificationSource' "$app/Info.plist")" = "$(git rev-parse HEAD)"
id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")
node node_modules/react-native/cli.js bundle --platform ios --dev false \
  --config tests/native/exclusive-send/metro.cjs --entry-file tests/native/exclusive-send/iphone.js \
  --sourcemap-output "$temp/probe.map" --bundle-output "$temp/probe.js"
jq -e '(.sources | any(endswith("react-native-get-random-values/index.js"))) and
  (.sources | any(endswith("exclusive-send/client.js"))) and
  (.sources | any(endswith("exclusive-send/network.js"))) and
  (.sources | all(contains("/node_modules/electrum-client/") | not))' "$temp/probe.map" >/dev/null
node_modules/hermes-compiler/hermesc/osx-bin/hermesc -O -emit-binary -out "$app/main.jsbundle" "$temp/probe.js"
codesign --force --sign - "$app"
read -r runtime device_type < <(xcrun simctl list devices available -j | jq -r '[.devices | to_entries[] | select(.key|contains(".iOS-")) | .key as $runtime | .value[] | select(.deviceTypeIdentifier|contains(".iPhone-")) | [$runtime,.deviceTypeIdentifier]] | last | @tsv')
sim=$(xcrun simctl create ExclusiveSendCheck "$device_type" "$runtime")
ipad_sim=
cleanup() {
  if [[ -n "$ipad_sim" ]]; then xcrun simctl delete "$ipad_sim" || true; fi
  xcrun simctl delete "$sim" || true
  rm -rf "$temp"
}
trap cleanup EXIT
xcrun simctl boot "$sim"
xcrun simctl bootstatus "$sim" -b
xcrun simctl install "$sim" "$app"
xcrun simctl launch "$sim" "$id"
read_report() {
  local target=$1 output=$2 data report i
  data=$(xcrun simctl get_app_container "$target" "$id" data)
  report="$data/Documents/exclusive-send.json"
  for ((i=0; i<180; i++)); do
    if [[ -s "$report" ]] && jq -e 'type == "object"' "$report" >/dev/null 2>&1; then
      cp "$report" "$output"
      return
    fi
    sleep 1
  done
  echo 'Missing native probe receipt' >&2
  return 1
}
read_report "$sim" "$temp/positive.json"
jq --arg source "$(git rev-parse HEAD)" --arg runtime "$runtime" --arg scope "$scope" \
  --arg capability "$public_capability" --arg deviceType "$device_type" \
  --arg runId "${GITHUB_RUN_ID:-}" --arg runAttempt "${GITHUB_RUN_ATTEMPT:-}" \
  '. + {sourceCommit:$source, runtime:$runtime, installedScope:$scope, installedCapability:$capability,
        deviceType:$deviceType, workflowRunId:$runId, workflowRunAttempt:$runAttempt, transport:"offline fixture"}' \
  "$temp/positive.json" > "$temp/positive-enriched.json"
cat "$temp/positive-enriched.json"
jq -e --arg scope "$scope" '.interfaceIdiom == "phone" and .protectedModeEnabled == true and .oneSendEnabled == true and .internalKeystone == ($scope == "internal-testing") and .publicProtectedKeystone == ($scope == "standard") and .keystoneOneSend == true and .inputCount == 2 and .replayCheckSkipped == false and .reducedBurialBlocked == true and .submitted == 1 and .exactBytes == true and .rewardRechecked == true and .transientFailureRecovered == true and (.txid|test("^[0-9a-f]{64}$"))' "$temp/positive-enriched.json" >/dev/null

# Use only ad-hoc-signed copies of the simulator product. These negative probes
# do not alter the compiled production tree or the signed distribution identity.
if [[ "$scope:$public_capability" == standard:enabled ]]; then
  negative() {
    local target=$1 test_scope=$2 marker=$3 idiom=$4 expected_public=$5 expected_one_send=$6 output=$7 device=$8
    /usr/libexec/PlistBuddy -c "Set :RedWalletKeystoneScope $test_scope" "$app/Info.plist"
    /usr/libexec/PlistBuddy -c "Set :RedWalletPublicProtectedHardware $marker" "$app/Info.plist"
    test "$(/usr/libexec/PlistBuddy -c 'Print :RedWalletKeystoneScope' "$app/Info.plist")" = "$test_scope"
    test "$(/usr/libexec/PlistBuddy -c 'Print :RedWalletPublicProtectedHardware' "$app/Info.plist")" = "$marker"
    codesign --force --sign - "$app"
    xcrun simctl install "$target" "$app"
    xcrun simctl launch "$target" "$id"
    read_report "$target" "$output"
    jq -e --arg idiom "$idiom" --arg scope "$test_scope" --argjson public "$expected_public" --argjson one "$expected_one_send" '
      .interfaceIdiom == $idiom and .internalKeystone == false and .publicProtectedKeystone == $public
      and .keystoneOneSend == ($scope == "standard") and .protectedModeEnabled == false
      and .oneSendEnabled == $one and .submitted == 0 and (has("txid") | not) and (has("error") | not)
    ' "$output" >/dev/null
    jq --arg scope "$test_scope" --arg marker "$marker" --arg device "$device" \
      '. + {installedScope:$scope,installedCapability:$marker,deviceType:$device}' "$output" > "$temp/negative-enriched.json"
    mv "$temp/negative-enriched.json" "$output"
    xcrun simctl uninstall "$target" "$id"
  }
  xcrun simctl uninstall "$sim" "$id"
  negative "$sim" standard disabled phone false true "$temp/standard-disabled.json" "$device_type"
  negative "$sim" unknown enabled phone false false "$temp/unknown-scope.json" "$device_type"
  read -r ipad_runtime ipad_type < <(xcrun simctl list devices available -j | jq -r '[.devices | to_entries[] | select(.key|contains(".iOS-")) | .key as $runtime | .value[] | select(.deviceTypeIdentifier|contains(".iPad-")) | [$runtime,.deviceTypeIdentifier]] | last | @tsv')
  ipad_sim=$(xcrun simctl create ExclusiveSendNegativeCheck "$ipad_type" "$ipad_runtime")
  xcrun simctl boot "$ipad_sim"
  xcrun simctl bootstatus "$ipad_sim" -b
  negative "$ipad_sim" standard enabled pad true false "$temp/ipad.json" "$ipad_type"
  jq --slurpfile disabled "$temp/standard-disabled.json" --slurpfile unknown "$temp/unknown-scope.json" --slurpfile ipad "$temp/ipad.json" '
    . + {negativeCapabilities:{standardDisabled:$disabled[0],unknownScope:$unknown[0],iPad:$ipad[0]}}
  ' "$temp/positive-enriched.json" > "$temp/complete.json"
  mv "$temp/complete.json" ios-exclusive-send.json
  cat ios-exclusive-send.json
else
  cp "$temp/positive-enriched.json" ios-exclusive-send.json
fi
