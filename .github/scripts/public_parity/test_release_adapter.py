"""In-memory workflow checks. No dispatch, package, signing or saved release receipt."""
from copy import deepcopy
import json
import runpy
import subprocess
import sys
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

from .gate_bundle_policy import ARTIFACTS, GATES, REPO, SOURCE, PRODUCTION, TREE
from .public_handoff_policy import APP, VERSION, PATHS, evidence_identity
from .public_qualification import SPEC, REPOSITORY_ID, collect, recheck
from .release_adapter import (
    RELEASE, context, github_read, package_fields, public_requested, verify_upload,
)


def reviewed_identity():
    # Only the public verification digests. No ZIP contents or transaction data.
    mixed, ui, funded = 18023142571, 18025460877, 18044240586
    return dict(
        sourceCommit=SOURCE, gitTree=TREE, productionTreeSha256=PRODUCTION,
        gates=[dict(runId=rid, workflow=wf, runAttempt=attempt, jobIds=list(jobs.values()))
               for rid, (wf, _, attempt, jobs) in GATES.items()],
        artifacts=[dict(artifactId=aid, sha256=entry[2]) for aid, entry in ARTIFACTS.items()],
        hardware=dict(
            sourceCommit=SOURCE, scope="standard", publicProtectedHardware="enabled",
            mixedInput=dict(
                artifactId=mixed, artifactSha256=ARTIFACTS[mixed][2],
                receiptSha256="59bad72f110a3bee87a3b70b0109029a3f808db4976b5c5d86666182ac911cf4",
                runId=ARTIFACTS[mixed][0], producerAttempt=1, qualificationAttempt=1,
                sourceCommit=SOURCE, installedScope="standard", publicProtectedKeystone=True,
            ),
            nativeUI=dict(
                artifactId=ui, artifactSha256=ARTIFACTS[ui][2],
                runId=ARTIFACTS[ui][0], producerAttempt=1, qualificationAttempt=1, specSha256=SPEC,
                protectedReceiptSha256="0451dfb75eb7237b9095472522c73a9ea0585ba1b858c05fda49022de2a52525",
                oneSendReceiptSha256="a9225115983eb945c25e57d21b16c9fb2610ce52cfaf5aa416c43dad8a85e5d9",
            ),
        ),
        funded=dict(
            sourceCommit=SOURCE, runId=ARTIFACTS[funded][0], producerJobId=161660648165,
            buildJobId=161655440458, artifactId=funded, artifactSha256=ARTIFACTS[funded][2],
            nativeReceiptSha256="a747e7dc4004be38ad72c14edb1259e23e1e610f50ac59df3b984bc6ca86369f",
            backendReceiptSha256="c76637279af01fe38318fe480b5b3eec7fa319bb2d15a28a3ca7a0aa5e0857bf",
            isolatedRegtest=True, stage="rbf", confirmations=2, continuousAcceptance=False, physicalPhone=False,
        ),
        android=dict(id=52218254675, source=SOURCE, workflow=".github/workflows/e2e-android.yml",
                     conclusion="success", runAttempt=3),
    )


class ReleaseAdapterTests(unittest.TestCase):
    def setUp(self):
        self.env = dict(
            GITHUB_REPOSITORY=REPO, GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF="refs/heads/main",
            GITHUB_WORKFLOW_REF=f"{REPO}/.github/workflows/{RELEASE}@refs/heads/main",
            GITHUB_WORKFLOW_SHA="b"*40, GITHUB_SHA="b"*40, GITHUB_JOB="build", GITHUB_RUN_ID="71",
            GITHUB_RUN_ATTEMPT="2", EXPECTED_KEYSTONE_SCOPE="standard", SOURCE_COMMIT=SOURCE,
            PUBLIC_SOURCE_COMMIT=SOURCE, NEW_BUILD_NUMBER="42",
        )
        self.upload = dict(self.env, GITHUB_JOB="testflight-upload", GITHUB_RUN_ID="72",
                           GITHUB_RUN_ATTEMPT="1", SIGNING_RUN_ID="71", SIGNING_RUN_ATTEMPT="2",
                           NEW_BUILD_NUMBER="")

    def test_workflow_context(self):
        self.assertFalse(public_requested({}))
        self.assertFalse(public_requested({"EXPECTED_KEYSTONE_SCOPE": "internal-testing"}))
        self.assertTrue(public_requested(self.env))
        for scope in ("internal-testing", "unknown", None):
            with self.assertRaises(ValueError):
                public_requested(dict(self.env, EXPECTED_KEYSTONE_SCOPE=scope))
        context(self.env)
        for key in self.env.keys() - {"NEW_BUILD_NUMBER"}:
            with self.subTest(key=key), self.assertRaises(ValueError):
                context({**self.env, key: "invalid"})

    def test_reject_unapproved_endpoints_before_invoking_cli(self):
        with patch("subprocess.Popen") as runner:
            for path in ["actions/runs/1", "repos/other/app/actions/runs/52218254588",
                         f"repos/{REPO}/actions/artifacts/1/zip", f"repos/{REPO}/actions/runs/52218254588/rerun"]:
                with self.assertRaises(ValueError):
                    github_read(path)
            runner.assert_not_called()

    def test_metadata_changes_between_reads(self):
        # Exercise collection and freshness only. Empty job lists and bytes cannot qualify.
        repo = dict(full_name=REPO, id=REPOSITORY_ID)
        pages = {}
        for rid, (wf, event, attempt, _) in GATES.items():
            path = f"actions/runs/{rid}"
            pages[path] = dict(id=rid, status="completed", conclusion="success", head_sha=SOURCE,
                               repository=repo, head_repository=repo, run_attempt=attempt, event=event,
                               path=".github/workflows/"+wf, head_branch="fixture", updated_at="fixture")
            pages[f"{path}/attempts/{attempt}/jobs?per_page=100"] = dict(total_count=0, jobs=[])
        for aid, (rid, name, digest) in ARTIFACTS.items():
            pages[f"actions/artifacts/{aid}"] = dict(
                id=aid, name=name, digest="sha256:"+digest, expired=False, size_in_bytes=1,
                expires_at="2099-01-01T00:00:00Z", created_at="fixture", workflow_run=dict(id=rid),
            )
        data = collect(lambda p: deepcopy(pages[p]), lambda aid: b"x")
        recheck(data, pages.__getitem__)
        for path, page in pages.items():
            if "id" in page:
                with self.subTest(path=path), self.assertRaises(ValueError):
                    recheck(data, lambda k: dict(pages[k], id=0) if k == path else pages[k])

    def test_raw_then_annotated_package_and_separate_upload(self):
        identity = evidence_identity(reviewed_identity())
        invalid = deepcopy(identity)
        invalid["hardware"]["mixedInput"]["receiptSha256"] = "0"*64
        with self.assertRaises(ValueError):
            evidence_identity(invalid)
        verified = dict(
            publicParity=identity, sourceCommit=SOURCE, androidQualified=True, androidGate=identity["android"],
            publicProtectedEvidence=identity["hardware"],
            gates=[dict(id=rid, source=SOURCE, conclusion="success", workflow=".github/workflows/"+wf,
                        runAttempt=attempt) for rid, (wf, _, attempt, _) in GATES.items()],
        )
        info = dict(CFBundleIdentifier=APP, CFBundleShortVersionString=VERSION, CFBundleVersion="42",
                    DTPlatformName="iphoneos", CFBundleSupportedPlatforms=["iPhoneOS"], UIDeviceFamily=[1],
                    RedWalletKeystoneScope="standard", RedWalletPublicProtectedHardware="enabled")
        raw = dict(sourceCommit=self.env["GITHUB_SHA"], signatureVerification="passed", keystoneScope="standard",
                   lightningNetwork="mainnet", ipaSha256="c"*64,
                   bundles=[dict(bundleId=b, version=VERSION, build="42", architectures=["arm64"])
                            for b in (APP, APP+".Stickers")])
        marker = package_fields(self.env, info, raw, verified)
        self.assertEqual(marker["publicProtectedHardware"], "enabled")
        annotated = dict({**raw, **marker}, sourceCommit=SOURCE, publicSourceCommit=SOURCE,
                         productionTreeSha256=PRODUCTION, productionPathCount=PATHS, qualification=verified,
                         orchestrationCommit=self.env["GITHUB_SHA"], sourceMappingVerification="passed")
        signed = dict(annotated, sourceRunId="71", sourceRunAttempt=2)
        with self.assertRaises(ValueError):
            package_fields(self.env, info, annotated, verified)
        self.assertEqual(package_fields(self.upload, info, raw, verified, signed), marker)
        for key, value in [("NEW_BUILD_NUMBER", "42"), ("SIGNING_RUN_ID", "72"), ("SIGNING_RUN_ATTEMPT", "3")]:
            with self.assertRaises(ValueError):
                package_fields({**self.upload, key: value}, info, raw, verified, signed)
        linker = runpy.run_path(str(Path(__file__).resolve().parents[1]/"link-ios-upload-receipt.py"))
        linked = linker["link_receipts"](signed, annotated, "71", "72", SOURCE, self.env["GITHUB_SHA"], 2, 1)
        verify_upload(self.upload, signed, linked, verified)
        for key in ("publicProtectedHardware", "uploadRunId", "ipaSha256"):
            with self.assertRaises(ValueError):
                verify_upload(self.upload, signed, {**linked, key: "invalid"}, verified)

        # Exercise the same isolated CLI as the upload job with synthetic receipts.
        script = Path(__file__).resolve().parents[1] / "link-ios-upload-receipt.py"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "upload.json"
            (root / "signed.json").write_text(json.dumps(signed))
            (root / "ios-release-gates.json").write_text(json.dumps(verified))
            payload = json.dumps(annotated)

            def invoke(env, body):
                target.write_text(body)
                return subprocess.run([sys.executable, "-I", "-B", str(script), "signed.json", target.name],
                                      cwd=root, env=env, capture_output=True, timeout=10)

            self.assertEqual(invoke(self.upload, payload).returncode, 0)
            self.assertEqual(json.loads(target.read_text()), linked)
            duplicate = '{"sourceCommit":"other",' + payload[1:]
            self.assertNotEqual(invoke(self.upload, duplicate).returncode, 0)
            self.assertEqual(target.read_text(), duplicate)
            for value in ("02", "+2", " 2", "2 ", "2\n", "\uff12", "", "0", "-2"):
                env = dict(self.upload, SIGNING_RUN_ATTEMPT=value)
                with self.subTest(attempt=value):
                    result = invoke(env, payload)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(b"Invalid signing attempt", result.stderr)
                    self.assertEqual(target.read_text(), payload)
                    with self.assertRaisesRegex(ValueError, "Invalid signing attempt"):
                        verify_upload(env, signed, linked, verified)
                    with self.assertRaisesRegex(ValueError, "Invalid signing attempt"):
                        package_fields(env, info, raw, verified, signed)
