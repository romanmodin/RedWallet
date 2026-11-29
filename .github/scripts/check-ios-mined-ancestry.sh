#!/usr/bin/env bash
set -euo pipefail
# Exercise the native metadata-only reader with an in-process protocol and the
# matching reference handler with synthetic node responses on loopback.
swift test --package-path blue_modules/redwallet-separation-http --scratch-path "$RUNNER_TEMP/ancestry-http-swift" \
  --parallel --num-workers 1 --disable-swift-testing --xunit-output "$RUNNER_TEMP/ancestry-http-tests.xml"
python3 - "$RUNNER_TEMP/ancestry-http-tests.xml" <<'PY_TESTS'
import sys
import xml.etree.ElementTree as ET
cases = {case.get('name', '').split('.')[-1].removesuffix('()') for case in ET.parse(sys.argv[1]).iter('testcase')
         if not any(case.find(tag) is not None for tag in ['failure', 'error', 'skipped'])}
required = {'testXbtTipBindsEachReadToItsRequestAndSeesSameHeightReplacement',
            'testXbtTipRejectsUnboundOrMalformedMetadata', 'testXbtTipRequiresAnEligibleConfiguredEndpoint'}
if not required <= cases:
    raise SystemExit(f'Missing passing reference tests: {sorted(required - cases)}. Cases: {sorted(cases)}')
PY_TESTS
python3 -B tests/unit/test_knots_chain_reference.py
# Only a copy of the packaged simulator binary receives the offline test bundle.
temp=$(mktemp -d)
app="$temp/BlueWallet.app"
ditto ios/build/Build/Products/Release-iphonesimulator/BlueWallet.app "$app"
test "$(/usr/libexec/PlistBuddy -c 'Print :DTPlatformName' "$app/Info.plist")" = iphonesimulator
# This probe exercises the compiled bridge with no network endpoint.
if /usr/libexec/PlistBuddy -c 'Print :RedWalletIndependentXbtTipURL' "$app/Info.plist" >/dev/null 2>&1; then
  echo 'The offline simulator probe requires an unconfigured XBT reference' >&2
  exit 1
fi
id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")
node node_modules/react-native/cli.js bundle --config tests/native/metro-ancestry.cjs --sourcemap-output "$temp/probe.map" --platform ios --dev false --entry-file tests/native/mined-ancestry-ios.js --bundle-output "$temp/probe.js"
# The qualification bundle must contain the offline transport exclusively.
jq -e '(.sources | any(endswith("/mined-ancestry-offline-http.ts"))) and
  (.sources | all(test("/class/xbt/separation-http(\\.native)?\\.ts$") | not))' "$temp/probe.map" >/dev/null
node_modules/hermes-compiler/hermesc/osx-bin/hermesc -O -emit-binary -out "$app/main.jsbundle" "$temp/probe.js"
codesign --force --sign - "$app"
read -r runtime device_type < <(xcrun simctl list devices available -j | jq -r '[.devices | to_entries[] | select(.key|contains(".iOS-")) | .key as $runtime | .value[] | select(.deviceTypeIdentifier|contains(".iPhone-")) | [$runtime,.deviceTypeIdentifier]] | last | @tsv')
sim=$(xcrun simctl create AncestryCheck "$device_type" "$runtime")
trap 'xcrun simctl delete "$sim"' EXIT
xcrun simctl boot "$sim"
xcrun simctl bootstatus "$sim" -b
xcrun simctl install "$sim" "$app"
xcrun simctl launch "$sim" "$id"
data=$(xcrun simctl get_app_container "$sim" "$id" data)
report="$data/Documents/ancestry-result.json"
for ((i=0; i<90; i++)); do
  if [[ -s "$report" ]]; then break; fi
  sleep 1
done
# The disposable probe contains only synthetic inputs. Print its bounded report
# before asserting flags so a failed check identifies its stage on the runner.
jq -c '{stage,error,hermes,checkpointWorkVerified,linked,unrelatedRejected,secondParentDiscovered,unsignedOneXbtVerified,partialHistoryVerified,twoInputsVerified,preExpiryMatureSendVerified,replacedTipRejected,unrelatedSignedSubmissionBlocked,unconfiguredNativeTipRejected,preparedUnsignedHardwareRequestVerified,physicalKeystoneReturnVerified}' "$report"
jq -e '. == {"checkpointWorkVerified":true,"hermes":true,"linked":true,"unrelatedRejected":true,"secondParentDiscovered":true,"unsignedOneXbtVerified":true,"partialHistoryVerified":true,"twoInputsVerified":true,"preExpiryMatureSendVerified":true,"replacedTipRejected":true,"unrelatedSignedSubmissionBlocked":true,"unconfiguredNativeTipRejected":true,"preparedUnsignedHardwareRequestVerified":true,"physicalKeystoneReturnVerified":true}' "$report"
jq --arg head "$(git rev-parse HEAD)" --arg runtime "$runtime" '. + {sourceCommit:$head,runtime:$runtime,syntheticNativeTipProtocolVerified:true}' "$report" > ios-ancestry-result.json
