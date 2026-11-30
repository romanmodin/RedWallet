#!/bin/bash
set -euo pipefail
temp=$(mktemp -d)
app="$temp/BlueWallet.app"
tar -xzf BlueWallet.app.tar.gz -C "$temp"
test "$(/usr/libexec/PlistBuddy -c 'Print :DTPlatformName' "$app/Info.plist")" = iphonesimulator
id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -addext extendedKeyUsage=serverAuth -keyout "$temp/key" -out "$temp/cert"
openssl x509 -in "$temp/cert" -outform der -out "$temp/root.cer"
read -r runtime model < <(xcrun simctl list devices available -j | jq -r '[.devices|to_entries[]|select(.key|contains(".iOS-"))|.key as $r|.value[]|select(.deviceTypeIdentifier|contains(".iPhone-"))|[$r,.deviceTypeIdentifier]]|last|@tsv')
sim=$(xcrun simctl create PrivateReference "$model" "$runtime")
trap 'xcrun simctl delete "$sim"; rm -rf "$temp"' EXIT
xcrun simctl boot "$sim"
xcrun simctl bootstatus "$sim" -b
xcrun simctl keychain "$sim" add-root-cert "$temp/root.cer"
python3 tests/native/private-reference-server.py "$temp/documents" "$temp/cert" "$temp/key" "$temp/port" &
pid=$!
trap 'kill "$pid" || true; xcrun simctl delete "$sim"; rm -rf "$temp"' EXIT
for i in {1..30}; do [[ -s "$temp/port" ]] && break; sleep 1; done
/usr/libexec/PlistBuddy -c "Add :RedWalletIndependentXbtTipURL string https://localhost:$(cat "$temp/port")/chain-reference" "$app/Info.plist"
node node_modules/react-native/cli.js bundle --platform ios --dev false --config tests/native/metro-ancestry.cjs --entry-file tests/native/private-reference-ios.js --bundle-output "$temp/probe.js"
node_modules/hermes-compiler/hermesc/osx-bin/hermesc -O -emit-binary -out "$app/main.jsbundle" "$temp/probe.js"
codesign --force --sign - "$app"
xcrun simctl install "$sim" "$app"
dir=$(xcrun simctl get_app_container "$sim" "$id" data)
test -d "$dir/Documents"
ln -s "$dir/Documents" "$temp/documents"
xcrun simctl launch "$sim" "$id"
for i in {1..120}; do [[ -s "$dir/Documents/personal-result.json" ]] && break; sleep 1; done
cat "$dir/Documents/personal-result.json"
jq -e '.protectedRequestPassed and .disconnectedRequestBlocked and .calls == 3 and .successfulReads == 2 and .nativeErrorCode == "proof_tip_failed"' "$dir/Documents/personal-result.json"
test -f "$temp/documents/disconnected-response-served"
jq --arg source '104bf186bb0739ae49b4ee8ff6f0d7b44e200b60' --arg driver "$GITHUB_SHA" --arg run "$GITHUB_RUN_ID" '. + {appSource:$source, artifact:15378686048, driver:$driver, run:$run, referenceReturned503:true}' "$dir/Documents/personal-result.json" > private-reference-receipt.json
