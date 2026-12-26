"""In-memory rejection cases. No package, receipt file or network access."""
import unittest

from .funded_receipt_policy import check_receipts
from .receipt_policy import strict_json
from .gate_bundle_policy import GATES, SOURCE
from .public_handoff_policy import APP, VERSION, REQUIRED_STEPS, public_marker, verify_steps
from .public_package_stage import check_build
from .public_qualification import qualify


class PublicPolicyTests(unittest.TestCase):
    def setUp(self):
        self.info = dict(
            CFBundleIdentifier=APP, CFBundleShortVersionString=VERSION, CFBundleVersion="42",
            DTPlatformName="iphoneos", CFBundleSupportedPlatforms=["iPhoneOS"], UIDeviceFamily=[1, 2],
            RedWalletKeystoneScope="standard", RedWalletPublicProtectedHardware="enabled",
        )
        self.request = dict(requested_scope="standard", source=SOURCE, expected_build="42")

    def test_export_requires_actual_marker_and_scope(self):
        result = public_marker(self.info, **self.request)
        self.assertEqual(result, {"keystoneScope": "standard", "publicProtectedHardware": "enabled"})
        for key in self.info:
            with self.subTest(key=key), self.assertRaises(ValueError):
                public_marker({k: v for k, v in self.info.items() if k != key}, **self.request)
        for change in [
            dict(RedWalletKeystoneScope="internal-testing"), dict(RedWalletKeystoneScope="unknown"),
            dict(RedWalletPublicProtectedHardware=True), dict(RedWalletPublicProtectedHardware="disabled"),
            dict(RedWalletQualificationSource=""), dict(CFBundleSupportedPlatforms=["iPhoneSimulator"]),
            dict(DTPlatformName="iphonesimulator"), dict(UIDeviceFamily=[2]), dict(UIDeviceFamily=[True]),
            dict(CFBundleVersion=42), dict(CFBundleIdentifier=APP + ".Stickers"),
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                public_marker({**self.info, **change}, **self.request)

    def test_export_must_match_request(self):
        for change in [
            dict(requested_scope="unknown"), dict(requested_scope="internal-testing"),
            dict(source="0" * 40), dict(expected_build="43"), dict(expected_build="042"),
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                public_marker(self.info, **{**self.request, **change})

    def test_extension_and_app_share_one_build(self):
        app = dict(bundleId=APP, version=VERSION, build="42", architectures=["arm64"])
        extension = dict(app, bundleId=APP + ".Stickers")
        self.assertEqual(check_build([extension, app]), "42")
        for pair in [
            [app], [app, app], [app, dict(extension, build="43")],
            [extension, dict(app, architectures=["x86_64"])],
        ]:
            with self.assertRaises(ValueError):
                check_build(pair)

    def test_wrong_request_stops_before_metadata(self):
        def unexpected(*args, **kwargs):
            self.fail("Unexpected I/O or gate evaluation")

        with self.assertRaises(ValueError):
            qualify(settings={"EXPECTED_KEYSTONE_SCOPE": "internal-testing"}, mapping={},
                    git_tree="", spec_bytes=b"", metadata=unexpected, archive=unexpected,
                    required_gates=unexpected, validate_gate=unexpected)

    def test_green_jobs_cannot_hide_missing_or_skipped_steps(self):
        done = dict(status="completed", conclusion="success")
        jobs = {}
        for rid, (_, _, _, names) in GATES.items():
            jobs[rid] = [
                dict(done, id=jid, name=name, run_id=rid, steps=[
                    dict(done, number=i, name=label)
                    for i, label in enumerate(REQUIRED_STEPS[jid], 1)
                ]) for name, jid in names.items()
            ]
        verify_steps(jobs)
        for batch in jobs.values():
            for job in batch:
                steps = job["steps"]
                for step in steps:
                    with self.subTest(label=step["name"]), self.assertRaises(ValueError):
                        step["conclusion"] = "skipped"
                        verify_steps(jobs)
                    step["conclusion"] = "success"
                for wrong in [steps[1:], steps + steps[:1], [dict(steps[0], number=True)] + steps[1:]]:
                    job["steps"] = wrong
                    with self.assertRaises(ValueError):
                        verify_steps(jobs)
                job["steps"] = steps

    def test_ambiguous_json(self):
        for raw in ['{"result":{"passed":false,"passed":true}}', '[NaN]', '[Infinity]', '[-Infinity]']:
            with self.assertRaises(ValueError):
                strict_json(raw)

    def test_funded_requires_two_matching_regtest_receipts(self):
        native = dict(
            sourceCommit=SOURCE, platform="ios", format="segwit", stage="rbf",
            continuousAcceptance=False, hostedNativeUi=True, physicalPhone=False,
            coldDeviceInteroperability=False, checkpointAdapted=True, verboseAddressLabelsAdapted=True,
            confirmations=2, highFeeDeclineBlockedBroadcast=True, decodedReviewVerified=True,
            original="a" * 64, replacement="b" * 64, height=152,
        )
        backend = dict(
            sourceCommit=SOURCE, chain="regtest", cleanupComplete=True, schemaVersion=1,
            checkpointAdapted=True, blake2bHeight=150, unansweredMethods={"test": 0},
            fundingTxids=["c" * 64, "d" * 64], transport={"tcpAccepted": 1, "tlsHandshakesCompleted": 1},
        )
        check_receipts(native, backend, SOURCE)
        for change in [
            dict(sourceCommit="0" * 40), dict(physicalPhone=True), dict(confirmations=1),
            dict(replacement=native["original"]), dict(highFeeDeclineBlockedBroadcast=1),
            dict(decodedReviewVerified=False), dict(height=151),
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                check_receipts({**native, **change}, backend, SOURCE)
        for change in [
            dict(sourceCommit="0" * 40), dict(cleanupComplete=False), dict(chain="main"),
            dict(transport=dict(backend["transport"], tlsHandshakesCompleted=0)),
            dict(unansweredMethods={"test": False}), dict(fundingTxids=["c" * 64] * 2),
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                check_receipts(native, {**backend, **change}, SOURCE)
