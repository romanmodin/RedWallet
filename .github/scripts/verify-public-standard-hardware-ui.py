#!/usr/bin/env python3
"""Require both native public-standard UI cases and their exact-source synthetic receipts."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess


def require(condition, message):
    if not condition:
        raise ValueError(message)


def matches(data, expected):
    return all(type(data.get(key)) is type(value) and data[key] == value for key, value in expected.items())


def verify_ui_receipts(protected, once, *, source, run_id, run_attempt, spec_digest):
    require(re.fullmatch(r"[0-9a-f]{40}", source) and re.fullmatch(r"[0-9a-f]{64}", spec_digest), "Invalid qualification source or test digest")
    require(re.fullmatch(r"[1-9][0-9]*", run_id) and re.fullmatch(r"[1-9][0-9]*", run_attempt), "Invalid workflow run or attempt")
    common = {
        "sourceCommit": source, "installedSource": source, "installedScope": "standard",
        "installedPublicProtectedHardware": "enabled", "workflowRunId": run_id, "workflowRunAttempt": run_attempt,
        "testSha256": spec_digest, "passed": True, "cleanupComplete": True, "broadcastCount": 1,
    }
    for receipt in (protected, once):
        require(matches(receipt, common), "Missing exact public native UI success/cleanup receipt")
        require("testError" not in receipt and "cleanupError" not in receipt, "Native UI test or cleanup failure")
        for key in ("nativeTlsConnections", "nativeCheckpointRequests"):
            require(type(receipt.get(key)) is int and receipt[key] > 0, "Missing actual native TLS/checkpoint activity")
    require(matches(protected, {
        "standardOptInCancellationVerified": True, "mutuallyExclusiveSwitchesVerified": True,
        "standardOptInPersistedAfterRelaunch": True, "protectedReturnedBytesMatched": True,
        "bothExplorerRoutesVerified": True, "missingProofBlocked": True, "oneSendOverrideCancelledBeforeExport": True,
        "oneSendOverrideExportVerified": True, "nextSendProtectionRestored": True,
        "nativeHTTPSRedirectBlocked": True, "nativeHTTPSChunkLimitBlocked": True, "nativeHTTPSDeadlineBlocked": True,
        "reselectionCancelledBeforeExport": True, "automaticReselectionVerified": True,
        "canceledQrSessionDiscarded": True, "reorgBeforeBroadcastBlocked": True,
        "offlineSigningCheckPassed": True, "sighashType": 1, "confirmations": 2,
    }), "Protected public Standard flow did not prove all safety and UI checks")
    require(type(protected.get("explorerCalls")) is int and protected["explorerCalls"] > 0, "No explorer calls")
    for key in ("btcRejection", "parentReplayRejection"):
        require(isinstance(protected.get(key), dict) and protected[key].get("allowed") is False, "Isolated opposite-chain refusal not verified")
    require(re.fullmatch(r"[0-9a-f]{64}", protected.get("txid", "")), "Missing confirmed synthetic transaction id")
    require(matches(once, {
        "defaultUnifiedSwitchesVerified": True, "freshAccountHardwareSigningOff": True, "oneSendCancelled": True,
        "standardSignatureReturned": True,
        "returnedBytesMatched": True, "oneSendExplorerReads": 0, "nextSendProtectionRestored": True,
    }), "Existing one-send confirmation or Unified restoration not verified")
    ordinary = once.get("ordinaryRequestSighashes")
    require(isinstance(ordinary, list) and len(ordinary) == 1 and type(ordinary[0]) is int and ordinary[0] == 1,
            "One-send request did not use ordinary SIGHASH_ALL")
    sighashes = once.get("nextSendSighashes")
    require(isinstance(sighashes, list) and bool(sighashes) and all(type(value) is int and value == 0x21 for value in sighashes),
            "Next send did not restore Unified signing")
    require(re.fullmatch(r"[0-9a-f]{64}", once.get("disposableXbtMempoolTxid", "")), "Missing one-send synthetic transaction id")


def main():
    directory = Path("artifacts/standard-hardware-native")
    protected = json.loads((directory / "receipt.json").read_text())
    once = json.loads((directory / "one-send-receipt.json").read_text())
    spec_digest = hashlib.sha256(Path("tests/e2e/standard-hardware-native.spec.ts").read_bytes()).hexdigest()
    source = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    verify_ui_receipts(protected, once, source=source, run_id=os.environ["GITHUB_RUN_ID"],
                       run_attempt=os.environ["GITHUB_RUN_ATTEMPT"], spec_digest=spec_digest)
    print("Verified both public-standard native UI qualification receipts; simulator and isolated fixtures only")


if __name__ == "__main__":
    main()
