"""Public simulator UI receipt validation. No candidate imports or commands."""
import re
from .receipt_policy import matches, require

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
