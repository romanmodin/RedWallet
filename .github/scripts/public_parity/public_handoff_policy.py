"""Public package and CI evidence checks. No I/O or release permissions.

For the verified app plist only, after the existing macOS signature, profile,
entitlement and Lightning checks. For handoff, the caller must independently
verify both runs using the existing workflow and fetch current gate evidence.
Never accept a self-reported manifest from an IPA as the trusted input.
"""
import hashlib
import json
import re

from .gate_bundle_policy import GATES, SOURCE, TREE, PRODUCTION, ARTIFACTS
from .receipt_policy import matches, require, strict_equal, validate_public_package_binding

APP = "com.romanmodin.redwallet"
VERSION = "8.0.1"
PATHS = 1189
# SHA256 of canonical identity fields from the independently verified CI archives
# and current-attempt job metadata. Excludes local audit notes and timestamps.
EVIDENCE_SHA256 = "365d1aca9f8948649e94132d9fb5aa6098c98f976c0564c756a3884111ee7046"
IDENTITY = ("sourceCommit", "gitTree", "productionTreeSha256", "gates",
            "artifacts", "hardware", "funded", "android")

REQUIRED_STEPS = {
    160197273580: ("Checkout project", "Run tests"),
    160197273925: ("Checkout project", "Verify iOS release policy offline", "Run tests",
                   "Verify mocked cross-chain settlement and restart recovery",
                   "Verify BTC signing with disposable SHA-256 coins",
                   "Save BTC consensus-test receipt",
                   "Verify standard hardware signing on shared-history isolated chains",
                   "Save standard hardware consensus-test receipt"),
    160197274069: ("Verify source commit", "Build", "Package APKs", "Upload APKs"),
    160203454451: ("Verify source commit", "Download APKs", "Restore APKs",
                   "Verify APK artifact source and contents", "Run tests"),
    160197273777: ("Enable the iOS 16 Lightning regtest variant",
                   "Verify patched renderer is a CocoaPods build input", "Build iOS simulator app",
                   "Package simulator app", "Upload simulator app", "Exercise Fabric unmounts in a disposable simulator"),
    160226089520: ("Download simulator app", "Restore simulator app", "Prepare pristine self-test simulator",
                   "Run pristine startup and wallet tests", "Run TLS tests"),
    160243691774: ("Run bash .github/scripts/test-tor-fee-fetch.sh",),
    160243693277: ("Build the disposable XBT Lightning peer", "Start a private compact-filter chain peer",
                   "Start the isolated routing peer", "Test the embedded engine on iPhone Simulator"),
    160243694682: ("Start a private compact-filter chain peer", "Test the embedded engine on iPhone Simulator"),
    160243694934: ("Sync a disposable public XBT node without funding it",),
    160243738665: ("Run python3 .github/scripts/test-ios-release-gates.py",),
    160243753527: ("Sync a disposable Tor XBT node without funding it",),
    160197970906: ("Test native proof HTTPS transport", "Verify iOS and Android proof adapter resolution",
                   "Check native fixture module loading", "Apply qualification-only source overlay",
                   "Build iOS simulator app", "Verify compiled source overlay", "Package simulator app",
                   "Upload simulator app", "Verify protected mixed-input Send on an offline iPhone",
                   "Upload protected mixed-input receipt"),
    160224858235: ("Check native fixture module loading", "Download simulator app", "Restore simulator app",
                   "Prepare isolated backend", "Verify exact simulator source", "Run watch-only standard signing flow",
                   "Verify both public-standard native UI receipts", "Upload verified public-standard UI receipts"),
    160288711869: ("Enable the embedded public XBT node for qualification", "Build iOS simulator app",
                   "Package simulator app", "Upload simulator app"),
    160288663850: ("Download simulator app", "Restore simulator app", "Prepare isolated backend",
                   "Run native stage rbf", "Run actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a"),
}


def verify_steps(jobs):
    """Additional checks after gate_bundle_policy.validate verified exact job/run identity."""
    expected = {jid for _, _, _, names in GATES.values() for jid in names.values()}
    require(set(REQUIRED_STEPS) == expected and set(jobs) == set(GATES), "Incomplete step policy or jobs")
    for rid, (_, _, _, names) in GATES.items():
        batch = jobs[rid]
        require(len(batch) == len(names) and {j["id"] for j in batch} == set(names.values()), "Wrong jobs")
        for job in batch:
            require(matches(job, {"run_id": rid, "status": "completed", "conclusion": "success"})
                    and names.get(job["name"]) == job["id"], "Wrong job identity or outcome")
            previous = 0
            for label in REQUIRED_STEPS[job["id"]]:
                steps = [s for s in job["steps"] if s["name"] == label]
                require(len(steps) == 1 and matches(steps[0], {"status": "completed", "conclusion": "success"}),
                        "Required step failed, skipped, duplicated or missing: " + label)
                number = steps[0]["number"]
                require(type(number) is int and number > previous, "Invalid step sequence")
                previous = number


def evidence_identity(bundle):
    """Called only on the freshly verified result from trusted orchestration."""
    data = {name: bundle[name] for name in IDENTITY}
    require(matches(data, {"sourceCommit": SOURCE, "gitTree": TREE, "productionTreeSha256": PRODUCTION,
            "gates": [{"runId": rid, "workflow": w, "runAttempt": a, "jobIds": list(ids.values())}
                      for rid, (w, _, a, ids) in GATES.items()],
            "artifacts": [{"artifactId": aid, "sha256": v[2]} for aid, v in ARTIFACTS.items()]}),
            "Reviewed gate or artifact identity changed")
    encoded = json.dumps(data, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()
    require(hashlib.sha256(encoded).hexdigest() == EVIDENCE_SHA256, "Qualification evidence changed")
    return data


def public_marker(info, *, requested_scope, source, expected_build):
    """Pass the verified, exported main app's Info.plist. Never derive the result from build flags."""
    require(source == SOURCE and requested_scope == "standard", "Wrong source or requested scope")
    require(isinstance(expected_build, str) and re.fullmatch(r"[1-9][0-9]*", expected_build), "Invalid build")
    require(matches(info, {"CFBundleIdentifier": APP, "CFBundleShortVersionString": VERSION,
            "CFBundleVersion": expected_build, "RedWalletKeystoneScope": "standard",
            "RedWalletPublicProtectedHardware": "enabled", "CFBundleSupportedPlatforms": ["iPhoneOS"]}),
            "Unexpected public app identity, platform, scope or capability")
    require("RedWalletQualificationSource" not in info and info.get("DTPlatformName") == "iphoneos",
            "Qualification-only or simulator package")
    devices = info.get("UIDeviceFamily")
    require(isinstance(devices, list) and all(type(x) is int for x in devices) and 1 in devices,
            "The export does not support iPhone")
    return {"keystoneScope": info["RedWalletKeystoneScope"],
            "publicProtectedHardware": info["RedWalletPublicProtectedHardware"]}


def verify_link(signed, linked, *, verified_bundle, orchestration, signing_id, signing_attempt,
                upload_id, upload_attempt, expected_build):
    """Additional public checks after main's link_receipts. No combined or legacy public path."""
    require(all(isinstance(x, str) and re.fullmatch(r"[1-9][0-9]*", x)
                for x in (signing_id, upload_id, expected_build)) and signing_id != upload_id,
            "Separate release runs and a specific build required")
    require(all(type(x) is int and x > 0 for x in (signing_attempt, upload_attempt)) and
            re.fullmatch(r"[a-f0-9]{40}", orchestration), "Invalid release attempt or workflow commit")
    identity = evidence_identity(verified_bundle)
    validate_public_package_binding(signed, linked, source=SOURCE, tree=PRODUCTION,
        expected_evidence=identity["hardware"], expected_android=identity["android"])
    require(not ({"uploadRunId", "uploadRunAttempt"} & signed.keys()), "Expected signing-only receipt")
    require(matches(linked, {"uploadRunId": upload_id, "uploadRunAttempt": upload_attempt}), "Wrong upload run")
    for receipt in (signed, linked):
        require(matches(receipt, {"sourceRunId": signing_id, "sourceRunAttempt": signing_attempt,
            "orchestrationCommit": orchestration, "productionPathCount": PATHS, "lightningNetwork": "mainnet"}),
            "Unexpected signing identity or network")
        bundles = receipt["bundles"]
        require(len(bundles) == 2 and {b["bundleId"] for b in bundles} == {APP, APP + ".Stickers"}
            and all(matches(b, {"version": VERSION, "build": expected_build, "architectures": ["arm64"]})
                    for b in bundles), "Wrong public package or extension")
        qualification = receipt["qualification"]
        require(strict_equal(qualification["publicParity"], identity), "Missing or mismatched exact evidence")
        gates = qualification["gates"]
        require(len(gates) == len(GATES) and {g["id"] for g in gates} == set(GATES), "Missing or duplicate gate")
        for gate in gates:
            workflow, _, attempt, _ = GATES[gate["id"]]
            require(matches(gate, {"id": int(gate["id"]), "workflow": ".github/workflows/" + workflow,
                    "source": SOURCE, "runAttempt": attempt, "conclusion": "success"}), "Unexpected gate attempt")
    require(strict_equal(signed["bundles"], linked["bundles"]) and
            strict_equal(signed["qualification"]["gates"], linked["qualification"]["gates"]),
            "Signing and upload disagree")
