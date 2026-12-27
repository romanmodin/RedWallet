import copy
import hashlib
import io
import json
import unittest
import zipfile
from .receipt_policy import (
    REPO, WORKFLOW, ARTIFACT_NAME, PROBE_STEP, UPLOAD_STEP, UI_PROOF_STEP, UI_UPLOAD_STEP, UI_ARTIFACT_NAME,
    validate_artifact, validate_public_evidence, validate_android, validate_public_package_binding,
)
from .public_ui_policy import verify_ui_receipts

SOURCE = 'a'*40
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
        verify_ui_receipts(protected, once, source=SOURCE, run_id="42", run_attempt="2", spec_digest=DIGEST)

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



RUN = 123
ARTIFACT = 456
PHONE = "com.apple.CoreSimulator.SimDeviceType.iPhone-fixture"
IPAD = "com.apple.CoreSimulator.SimDeviceType.iPad-fixture"

def fixture():
    neg = lambda scope, marker, idiom, public, one, device: dict(
        installedScope=scope, installedCapability=marker, interfaceIdiom=idiom, internalKeystone=False,
        publicProtectedKeystone=public, keystoneOneSend=scope=='standard', protectedModeEnabled=False,
        oneSendEnabled=one, submitted=0, deviceType=device)
    return dict(
        sourceCommit=SOURCE,workflowRunId=str(RUN),workflowRunAttempt='2',transport='offline fixture',
        installedScope='standard',installedCapability='enabled',interfaceIdiom='phone',
        deviceType=PHONE,runtime='com.apple.CoreSimulator.SimRuntime.iOS-26-2',
        internalKeystone=False,publicProtectedKeystone=True,keystoneOneSend=True,protectedModeEnabled=True,oneSendEnabled=True,
        inputCount=2,replayCheckSkipped=False,reducedBurialBlocked=True,submitted=1,exactBytes=True,rewardRechecked=True,
        transientFailureRecovered=True,txid='b'*64,negativeCapabilities={
            'standardDisabled':neg('standard','disabled','phone',False,True,PHONE),
            'unknownScope':neg('unknown','enabled','phone',False,False,PHONE),
            'iPad':neg('standard','enabled','pad',True,False,IPAD),
        })

def package(receipt):
    content=io.BytesIO()
    with zipfile.ZipFile(content,'w') as z: z.writestr('ios-exclusive-send.json', json.dumps(receipt))
    data=content.getvalue()
    digest=hashlib.sha256(data).hexdigest()
    return data,digest

class Tests(unittest.TestCase):
    def setUp(self):
        repo={'full_name':REPO}
        self.run=dict(id=RUN,head_sha=SOURCE,path=WORKFLOW,status='completed',conclusion='success',repository=repo,
                      head_repository=repo,head_branch='release/ios-combined-lightning-public-protected-fixture',run_attempt=2)
        self.jobs=[dict(name=n,status='completed',conclusion='success',run_id=RUN,head_sha=SOURCE,run_attempt=2)
                   for i,n in enumerate(('build','Watch-only signing on iOS simulator'))]
        self.jobs[0]['steps']=[dict(name=n,conclusion='success') for n in (PROBE_STEP,UPLOAD_STEP)]
        self.jobs[1]["steps"]=[dict(name=n,conclusion="success") for n in (UI_PROOF_STEP,UI_UPLOAD_STEP)]
        self.receipt=fixture()
    def call(self, receipt=None, archive=None, changed=None):
        data,digest=package(self.receipt if receipt is None else receipt)
        artifact=dict(id=ARTIFACT,name=ARTIFACT_NAME,expired=False,digest='sha256:'+digest,workflow_run={'id':RUN,'head_sha':SOURCE})
        if changed: artifact.update(changed)
        return validate_artifact(self.run,self.jobs,artifact,data if archive is None else archive,source=SOURCE,run_id=RUN,
                                 artifact_id=ARTIFACT,expected_digest=digest)
    def test_current_build_attempt(self):
        self.assertEqual(self.call()['producerAttempt'],2)
    def test_every_critical_field_missing(self):
        for key in self.receipt:
            bad=copy.deepcopy(self.receipt);bad.pop(key)
            with self.subTest(key=key), self.assertRaises((ValueError,KeyError,TypeError)): self.call(receipt=bad)
    def test_wrong_proof_and_negative_cases(self):
        for key,value in [('submitted',True),('inputCount',True),('internalKeystone',True),('replayCheckSkipped',True),('installedScope','internal-testing'),('workflowRunAttempt','1'),('sourceCommit','c'*40)]:
            with self.subTest(key=key), self.assertRaises(ValueError): self.call(receipt=dict(self.receipt,**{key:value}))
        for name in self.receipt['negativeCapabilities']:
            for key in self.receipt['negativeCapabilities'][name]:
                bad=copy.deepcopy(self.receipt);bad['negativeCapabilities'][name].pop(key)
                with self.subTest(name=name,key=key),self.assertRaises(ValueError): self.call(receipt=bad)
    def test_metadata_digest_and_step(self):
        for change in [{'expired':True},{'id':1},{'name':'other'},{'workflow_run':{'id':1,'head_sha':SOURCE}},{'digest':'sha256:'+'c'*64}]:
            with self.subTest(change=change),self.assertRaises(ValueError): self.call(changed=change)
        with self.assertRaises(ValueError): self.call(archive=b'wrong')
        self.jobs[0]['steps'][0]['conclusion']='skipped'
        with self.assertRaises(ValueError): self.call()
    def test_missing_or_unsuccessful_ui_gate(self):
        for steps in ([], [dict(name=UI_PROOF_STEP, conclusion="skipped")], [dict(name=UI_PROOF_STEP, conclusion="failure")]):
            self.jobs[1]["steps"]=steps
            with self.subTest(steps=steps),self.assertRaises(ValueError): self.call()
    def test_old_successful_producer_is_rejected(self):
        for job in self.jobs:
            job["run_attempt"]=1
            with self.assertRaises(ValueError): self.call()
            job["run_attempt"]=2

    def test_wrong_run(self):
        self.run['head_branch']='release/ios-combined-lightning-exclusive-fixture'
        with self.assertRaises(ValueError): self.call()

class PublicPairTests(unittest.TestCase):
    def setUp(self):
        h = Tests()
        h.setUp()
        self.run, self.jobs, self.mixed = h.run, h.jobs, h.receipt
        self.verify_ui = verify_ui_receipts
        self.spec = DIGEST
        self.pair = fixtures()
        for r in self.pair:
            r.update(sourceCommit=SOURCE, installedSource=SOURCE, workflowRunId=str(RUN))

    def validate(self, *, members=None, ui_changes=None, digest_change=None, spec_change=None):
        mixed_archive, mixed_digest = package(self.mixed)
        mixed = dict(id=ARTIFACT, name=ARTIFACT_NAME, expired=False, digest="sha256:"+mixed_digest,
                     workflow_run={"id":RUN,"head_sha":SOURCE})
        ui_buffer = io.BytesIO()
        with zipfile.ZipFile(ui_buffer, "w") as z:
            for name, value in (members if members is not None else
                                zip(("receipt.json", "one-send-receipt.json"), self.pair)):
                z.writestr(name, json.dumps(value))
        archive = ui_buffer.getvalue()
        digest = hashlib.sha256(archive).hexdigest()
        ui = dict(id=ARTIFACT+1, name=UI_ARTIFACT_NAME, expired=False, digest="sha256:"+digest,
                  workflow_run={"id":RUN,"head_sha":SOURCE})
        if ui_changes: ui.update(ui_changes)
        return validate_public_evidence(self.run, self.jobs, mixed, mixed_archive, ui, archive,
                                        source=SOURCE, run_id=RUN, mixed_id=ARTIFACT,
                                        mixed_digest=mixed_digest, ui_id=ARTIFACT+1,
                                        ui_digest=digest_change or digest, spec_digest=spec_change or self.spec,
                                        verify_ui=self.verify_ui)

    def test_valid_matched_attempts(self):
        evidence = self.validate()
        self.assertEqual(evidence["mixedInput"]["producerAttempt"],2)
        self.assertEqual(evidence["nativeUI"]["producerAttempt"],2)
        self.assertNotEqual(evidence["nativeUI"]["protectedReceiptSha256"],evidence["nativeUI"]["oneSendReceiptSha256"])

    def test_wrong_ui_pin_or_metadata(self):
        for changes in ({"id":ARTIFACT},{"expired":True},{"name":"wrong"},{"workflow_run":{"id":RUN+1,"head_sha":SOURCE}}):
            with self.subTest(changes=changes),self.assertRaises(ValueError):
                self.validate(ui_changes=changes)
        for field in ("digest_change","spec_change"):
            with self.subTest(field=field),self.assertRaises(ValueError):
                self.validate(**{field:"0"*64})

    def test_wrong_members(self):
        p,o = self.pair
        for m in ([("receipt.json",p)], [("receipt.json",p),("one-send-receipt.json",p)],
                  [("receipt.json",p),("other.json",o)], [("receipt.json",p),("one-send-receipt.json",o),("extra.json",o)]):
            with self.subTest(names=[name for name,_ in m]),self.assertRaises(ValueError):
                self.validate(members=m)

    def test_missing_actual_upload_step(self):
        self.jobs[1]["steps"].pop()
        with self.assertRaises(ValueError): self.validate()

    def test_stale_ui_and_wrong_scope(self):
        for key, value in (("workflowRunAttempt","1"),("workflowRunId","122"),("installedScope","internal-testing"),
                           ("installedPublicProtectedHardware","disabled"),("sourceCommit","f"*40)):
            original = self.pair[1][key]
            self.pair[1][key]=value
            with self.subTest(key=key),self.assertRaises(ValueError):
                self.validate()
            self.pair[1][key]=original

class HandoffTests(unittest.TestCase):
    def setUp(self):
        pair = PublicPairTests()
        pair.setUp()
        self.evidence = pair.validate()
        repo = {"full_name":REPO}
        self.run = dict(pair.run,id=124,path=".github/workflows/e2e-android.yml",repository=repo,head_repository=repo)
        self.jobs = [dict(name=n,status="completed",conclusion="success",run_id=124,head_sha=SOURCE,run_attempt=2)
                     for i,n in enumerate(("build","test"))]
        self.android = validate_android(self.run,self.jobs,source=SOURCE,run_id=124)
        self.tree = "e"*64
        self.signed = dict(sourceCommit=SOURCE,publicSourceCommit=SOURCE,productionTreeSha256=self.tree,
                           keystoneScope="standard",publicProtectedHardware="enabled",signatureVerification="passed",
                           sourceMappingVerification="passed",ipaSha256="f"*64,
                           qualification=dict(sourceCommit=SOURCE,publicProtectedEvidence=self.evidence,
                                              androidGate=self.android,androidQualified=True))
        self.uploaded = copy.deepcopy(self.signed)

    def check(self):
        validate_public_package_binding(self.signed,self.uploaded,source=SOURCE,tree=self.tree,
                                        expected_evidence=self.evidence,expected_android=self.android)

    def test_exact_public_handoff(self):
        self.check()

    def test_wrong_android_job(self):
        for change in ({"head_sha":"b"*40},{"conclusion":"failure"},{"run_attempt":0},{"run_id":123}):
            original=self.jobs[1].copy()
            self.jobs[1].update(change)
            with self.subTest(change=change),self.assertRaises(ValueError):
                validate_android(self.run,self.jobs,source=SOURCE,run_id=124)
            self.jobs[1]=original

    def test_wrong_scope_marker_and_ipa(self):
        for field,value in (("keystoneScope","internal-testing"),("publicProtectedHardware","disabled"),
                            ("publicProtectedHardware",True),("sourceCommit","b"*40),
                            ("productionTreeSha256","b"*64),("ipaSha256","b"*64)):
            orig=self.uploaded[field]
            self.uploaded[field]=value
            with self.subTest(field=field),self.assertRaises(ValueError): self.check()
            self.uploaded[field]=orig

    def test_nested_integer_bool_not_equivalent(self):
        self.uploaded["qualification"]["publicProtectedEvidence"]["mixedInput"]["producerAttempt"] = True
        with self.assertRaises(ValueError): self.check()

    def test_changed_artifact_or_gate(self):
        for field,value in (("androidQualified",False),("androidGate",{}),("publicProtectedEvidence",{})):
            orig=self.uploaded["qualification"][field]
            self.uploaded["qualification"][field]=value
            with self.subTest(field=field),self.assertRaises(ValueError): self.check()
            self.uploaded["qualification"][field]=orig
        self.uploaded["qualification"]["publicProtectedEvidence"]["nativeUI"]["artifactId"]=1234567
        with self.assertRaises(ValueError): self.check()

if __name__=='__main__': unittest.main()
