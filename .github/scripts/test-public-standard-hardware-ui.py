"""Offline synthetic mutations; never create or publish native receipts."""
import copy
import runpy
from pathlib import Path
import unittest

verify = runpy.run_path(str(Path(__file__).with_name("verify-public-standard-hardware-ui.py")))["verify_ui_receipts"]
SOURCE = "a" * 40
DIGEST = "b" * 64


def fixtures():
    common = dict(sourceCommit=SOURCE, installedSource=SOURCE, installedScope="standard",
                  installedPublicProtectedHardware="enabled", workflowRunId="42", workflowRunAttempt="2",
                  testSha256=DIGEST, passed=True, cleanupComplete=True, broadcastCount=1,
                  nativeTlsConnections=1, nativeCheckpointRequests=1)
    protected = dict(common, standardOptInCancellationVerified=True, mutuallyExclusiveSwitchesVerified=True,
                     standardOptInPersistedAfterRelaunch=True, protectedReturnedBytesMatched=True,
                     bothExplorerRoutesVerified=True, missingProofBlocked=True, oneSendOverrideCancelledBeforeExport=True,
                     oneSendOverrideExportVerified=True, nextSendProtectionRestored=True,
                     nativeHTTPSRedirectBlocked=True, nativeHTTPSChunkLimitBlocked=True, nativeHTTPSDeadlineBlocked=True,
                     reselectionCancelledBeforeExport=True, automaticReselectionVerified=True,
                     canceledQrSessionDiscarded=True, reorgBeforeBroadcastBlocked=True,
                     offlineSigningCheckPassed=True, sighashType=1, confirmations=2, explorerCalls=3,
                     btcRejection={"allowed":False}, parentReplayRejection={"allowed":False}, txid="c"*64)
    once = dict(common, defaultUnifiedSwitchesVerified=True, freshAccountHardwareSigningOff=True, oneSendCancelled=True,
                ordinaryRequestSighashes=[1], standardSignatureReturned=True, returnedBytesMatched=True,
                oneSendExplorerReads=0, nextSendProtectionRestored=True, nextSendSighashes=[0x21],
                disposableXbtMempoolTxid="d"*64)
    return protected, once


class ReceiptTests(unittest.TestCase):
    def validate(self, protected, once):
        verify(protected, once, source=SOURCE, run_id="42", run_attempt="2", spec_digest=DIGEST)

    def test_valid_synthetic_pair(self):
        self.validate(*fixtures())

    def test_every_required_field_missing_fails(self):
        original = fixtures()
        for index in range(2):
            for key in original[index]:
                pair = copy.deepcopy(original)
                del pair[index][key]
                with self.subTest(index=index, key=key), self.assertRaises((ValueError, TypeError)):
                    self.validate(*pair)

    def test_mutations_rejected(self):
        for index, key, value in (
            (0,"installedScope","internal-testing"),(1,"installedPublicProtectedHardware","disabled"),
            (0,"workflowRunAttempt","1"),(1,"workflowRunId","41"),(0,"sourceCommit","c"*40),
            (1,"installedSource","c"*40),(0,"testSha256","d"*64),(1,"cleanupComplete",False),
            (0,"broadcastCount",True),(1,"broadcastCount",2),(0,"nativeTlsConnections",0),
            (0,"btcRejection",{"allowed":0}),(0,"sighashType",True),
            (1,"ordinaryRequestSighashes",[True]),(1,"nextSendSighashes",[1]),
            (1,"nextSendSighashes",[]),(1,"oneSendExplorerReads",False),(0,"testError","failure"),
            (1,"cleanupError","failure"),(0,"passed",False)
        ):
            pair=fixtures();pair[index][key]=value
            with self.subTest(index=index,key=key,value=value), self.assertRaises(ValueError):
                self.validate(*pair)

    def test_cross_case_receipts_cannot_substitute(self):
        protected, once = fixtures()
        for receipt in (protected, once):
            with self.assertRaises(ValueError):
                self.validate(receipt, receipt)


if __name__ == "__main__":
    unittest.main()
