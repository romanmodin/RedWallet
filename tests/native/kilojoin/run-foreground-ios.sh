#!/usr/bin/env bash
set -euo pipefail
# Use a private copy of the simulator app. Its fixture never enters the distribution bundle.
fixture_dir="$(mktemp -d)"
trap 'rm -rf "$fixture_dir"' EXIT
app="$fixture_dir/BlueWallet.app"
ditto ios/build/Build/Products/Release-iphonesimulator/BlueWallet.app "$app"
node_modules/.bin/react-native bundle --platform ios --dev false --max-workers 2 \
  --entry-file tests/native/kilojoin/foreground-app.tsx --bundle-output "$fixture_dir/foreground.js"
node_modules/hermes-compiler/hermesc/osx-bin/hermesc -O -emit-binary -out "$app/main.jsbundle" "$fixture_dir/foreground.js"
codesign --force --sign - --preserve-metadata=identifier,entitlements,flags "$app"
# The regular wallet tests use a fresh simulator created after this step.
jq --arg app "$app" --arg id "${REDWALLET_PREBOOT_SIMULATOR:?missing selected simulator}" \
  '.apps["ios.release"].binaryPath = $app | .devices.simulator.device = {id: $id}' .detoxrc.json > "$fixture_dir/detox.json"
KILOJOIN_FOREGROUND_FIXTURE=1 node_modules/.bin/detox test --config-path "$fixture_dir/detox.json" -c ios.release \
  tests/e2e/kilojoin-foreground.spec.js --runTestsByPath --headless --retries 0 --record-logs failing --artifacts-location ./artifacts/kilojoin
