#!/usr/bin/env bash
# Best-effort, bounded diagnostics before emulator-runner tears down the device.
# The caller owns the original test exit status.
set -uo pipefail
artifacts_dir="${1:?Pass the artifacts directory}"
mkdir -p "$artifacts_dir"
adb_command=(adb -s "${ANDROID_SERIAL:-emulator-5554}")
capture() {
  local name=$1 budget=$2
  shift 2
  timeout --signal=TERM --kill-after=5s "$budget" "${adb_command[@]}" "$@" > "$artifacts_dir/$name.log" 2>&1
  local status=$?
  printf '%s exit=%s\n' "$name" "$status" >> "$artifacts_dir/diagnostic-status.log"
}
capture emulator-devices 10s devices -l
capture emulator-final-logcat 15s logcat -b all -d
capture emulator-last-anr 15s shell dumpsys activity lastanr
capture emulator-window 10s shell dumpsys window
capture emulator-activity 10s shell dumpsys activity activities
capture emulator-processes 10s shell ps -A
capture emulator-system-anr 10s shell dumpsys dropbox --print system_app_anr
capture emulator-app-anr 10s shell dumpsys dropbox --print data_app_anr
exit 0
