#!/usr/bin/env bash
set -euo pipefail
# The probe runs in a copy of the internal simulator product, on a fresh iPhone.
temp=$(mktemp -d)
app="$temp/BlueWallet.app"
ditto ios/build/Build/Products/Release-iphonesimulator/BlueWallet.app "$app"
test "$(/usr/libexec/PlistBuddy -c 'Print :DTPlatformName' "$app/Info.plist")" = iphonesimulator
test "$(/usr/libexec/PlistBuddy -c 'Print :RedWalletKeystoneScope' "$app/Info.plist")" = internal-testing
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
trap 'xcrun simctl delete "$sim"' EXIT
xcrun simctl boot "$sim"
xcrun simctl bootstatus "$sim" -b
xcrun simctl install "$sim" "$app"
xcrun simctl launch "$sim" "$id"
data=$(xcrun simctl get_app_container "$sim" "$id" data)
report="$data/Documents/exclusive-send.json"
for ((i=0; i<180; i++)); do
  if [[ -s "$report" ]]; then break; fi
  sleep 1
done
test -s "$report"
jq --arg source "$(git rev-parse HEAD)" --arg runtime "$runtime" '. + {sourceCommit:$source, runtime:$runtime, transport:"offline fixture"}' "$report" > ios-exclusive-send.json
cat ios-exclusive-send.json
jq -e '.inputCount == 2 and .replayCheckSkipped == false and .reducedBurialBlocked == true and .submitted == 1 and .exactBytes == true and .rewardRechecked == true and .transientFailureRecovered == true and (.txid|test("^[0-9a-f]{64}$"))' ios-exclusive-send.json >/dev/null
