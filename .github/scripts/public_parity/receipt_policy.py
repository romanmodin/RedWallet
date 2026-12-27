"""Public verification helpers. No GitHub calls, signing or live credentials."""
import hashlib
import io
import json
import re
import zipfile

REPO = "romanmodin/RedWallet"
WORKFLOW = ".github/workflows/standard-hardware-ios.yml"
ARTIFACT_NAME = "keystone-protected-mixed-input-receipt"
PROBE_STEP = "Verify protected mixed-input Send on an offline iPhone"
UPLOAD_STEP = "Upload protected mixed-input receipt"
UI_PROOF_STEP = "Verify both public-standard native UI receipts"
UI_UPLOAD_STEP = "Upload verified public-standard UI receipts"
UI_ARTIFACT_NAME = "public-standard-native-ui-receipts"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def strict_equal(a, b):
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(strict_equal(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(strict_equal(x, y) for x, y in zip(a, b))
    return a == b


def matches(record, expected):
    return all(key in record and strict_equal(record[key], value) for key, value in expected.items())


def strict_json(data):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, "Duplicate JSON evidence key")
            result[key] = value
        return result
    def invalid_constant(value):
        raise ValueError("Non-finite evidence value")
    return json.loads(data, object_pairs_hook=unique, parse_constant=invalid_constant)


def check_receipt(receipt, source, run_id, producer_attempt):
    require(matches(receipt, {
        "sourceCommit": source, "workflowRunId": str(run_id),
        "workflowRunAttempt": str(producer_attempt), "transport": "offline fixture",
        "installedScope": "standard", "installedCapability": "enabled", "interfaceIdiom": "phone",
        "internalKeystone": False, "publicProtectedKeystone": True, "keystoneOneSend": True,
        "protectedModeEnabled": True, "oneSendEnabled": True,
        "inputCount": 2, "replayCheckSkipped": False, "reducedBurialBlocked": True, "submitted": 1,
        "exactBytes": True, "rewardRechecked": True, "transientFailureRecovered": True,
    }), "Missing exact public protected hardware receipt")
    require(re.fullmatch(r"[0-9a-f]{64}", receipt.get("txid", "")), "Missing synthetic transaction digest")
    require(".iPhone-" in receipt.get("deviceType", "") and ".iOS-" in receipt.get("runtime", ""), "Expected iPhone simulator")
    require("error" not in receipt, "Probe reported an error")
    negatives = receipt.get("negativeCapabilities")
    require(isinstance(negatives, dict) and set(negatives) == {"standardDisabled", "unknownScope", "iPad"}, "Missing native negative cases")
    for name, scope, marker, idiom, public, one_send, device in [
        ("standardDisabled", "standard", "disabled", "phone", False, True, ".iPhone-"),
        ("unknownScope", "unknown", "enabled", "phone", False, False, ".iPhone-"),
        ("iPad", "standard", "enabled", "pad", True, False, ".iPad-"),
    ]:
        negative = negatives[name]
        require(matches(negative, {
            "installedScope": scope, "installedCapability": marker, "interfaceIdiom": idiom,
            "internalKeystone": False, "publicProtectedKeystone": public, "keystoneOneSend": scope == "standard",
            "protectedModeEnabled": False, "oneSendEnabled": one_send, "submitted": 0,
        }) and device in negative.get("deviceType", "") and "error" not in negative and "txid" not in negative,
            "Unsupported device or scope was not refused: " + name)


def validate_artifact(run, jobs, artifact, archive, *, source, run_id, artifact_id, expected_digest):
    """Pin the archive digest/ID, successful exact source, current attempt, and successful producer attempt.
    The caller must retrieve jobs from the trusted run and current attempt, and metadata/archive from GitHub.
    This verifier has no network access and cannot change release configuration.
    """
    require(re.fullmatch(r"[0-9a-f]{40}", source) and re.fullmatch(r"[0-9a-f]{64}", expected_digest), "Invalid reviewed pin")
    require(matches(run, {"id": run_id, "head_sha": source, "path": WORKFLOW, "status":"completed", "conclusion":"success"})
        and run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPO,
        "Wrong or unsuccessful native qualification run")
    require(run.get("head_branch","").startswith("release/ios-combined-lightning-public-protected-"), "Wrong qualification branch")
    for name in ("build", "Watch-only signing on iOS simulator"):
        found = [job for job in jobs if job["name"] == name]
        require(len(found) == 1 and matches(found[0], {"status":"completed","conclusion":"success","run_id":run_id,"head_sha":source}), "Required hardware job failed or missing")
    build = next(job for job in jobs if job["name"] == "build")
    attempt = build["run_attempt"]
    require(type(attempt) is int and attempt == run["run_attempt"], "Wrong build attempt")
    for step in (PROBE_STEP, UPLOAD_STEP):
        require([value["conclusion"] for value in build.get("steps",[]) if value["name"] == step] == ["success"], "Native proof step or artifact upload did not pass")
    ui = next(job for job in jobs if job["name"] == "Watch-only signing on iOS simulator")
    require(type(ui["run_attempt"]) is int and ui["run_attempt"] == run["run_attempt"], "Wrong native UI job attempt")
    for step_name in (UI_PROOF_STEP, UI_UPLOAD_STEP):
        require([step["conclusion"] for step in ui.get("steps", []) if step["name"] == step_name] == ["success"], "Both native UI cases were not verified and uploaded")
    require(matches(artifact, {"id":artifact_id,"name":ARTIFACT_NAME,"expired":False,"digest":"sha256:"+expected_digest})
        and matches(artifact["workflow_run"], {"id":run_id,"head_sha":source}), "Wrong receipt artifact")
    require(len(archive) <= 65536 and hashlib.sha256(archive).hexdigest() == expected_digest, "Receipt archive digest mismatch")
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        require(z.namelist() == ["ios-exclusive-send.json"] and z.infolist()[0].file_size <= 65536, "Unexpected receipt archive contents")
        receipt_bytes = z.read("ios-exclusive-send.json")
    receipt = strict_json(receipt_bytes)
    check_receipt(receipt, source, run_id, attempt)
    return {"artifactId":artifact_id,"artifactSha256":expected_digest,"receiptSha256":hashlib.sha256(receipt_bytes).hexdigest(),
            "runId":run_id,"producerAttempt":attempt,"qualificationAttempt":run["run_attempt"],"sourceCommit":source,
            "installedScope":"standard","publicProtectedKeystone":True}


def validate_public_evidence(run, jobs, mixed_artifact, mixed_archive, ui_artifact, ui_archive, *,
                             source, run_id, mixed_id, mixed_digest, ui_id, ui_digest, spec_digest,
                             verify_ui):
    """Return compact identity and digest binding for the trusted release workflow.
    verify_ui MUST come from trusted reviewed orchestration, never candidate code at signing.
    This function consumes only supplied metadata and bytes; it does not fetch or sign.
    """
    mixed = validate_artifact(run, jobs, mixed_artifact, mixed_archive, source=source,
                              run_id=run_id, artifact_id=mixed_id, expected_digest=mixed_digest)
    require(type(ui_id) is int and type(mixed_id) is int and ui_id > 0 and mixed_id > 0 and ui_id != mixed_id,
            "Distinct reviewed artifact IDs required")
    require(re.fullmatch(r"[0-9a-f]{64}", ui_digest) and re.fullmatch(r"[0-9a-f]{64}", spec_digest),
            "Invalid reviewed UI archive/test pin")
    require(matches(ui_artifact, {"id": ui_id, "name": UI_ARTIFACT_NAME, "expired": False,
                                  "digest": "sha256:" + ui_digest})
            and matches(ui_artifact["workflow_run"], {"id": run_id, "head_sha": source}),
            "Wrong UI receipt artifact")
    require(len(ui_archive) <= 131072 and hashlib.sha256(ui_archive).hexdigest() == ui_digest,
            "UI receipt archive digest mismatch")
    with zipfile.ZipFile(io.BytesIO(ui_archive)) as z:
        names = ["receipt.json", "one-send-receipt.json"]
        require(len(z.infolist()) == 2 and set(z.namelist()) == set(names) and
                all(info.file_size <= 65536 for info in z.infolist()), "Unexpected UI receipt archive contents")
        protected_bytes, once_bytes = (z.read(name) for name in names)
    ui = next(job for job in jobs if job["name"] == "Watch-only signing on iOS simulator")
    attempt = ui["run_attempt"]
    verify_ui(strict_json(protected_bytes), strict_json(once_bytes), source=source, run_id=str(run_id),
              run_attempt=str(attempt), spec_digest=spec_digest)
    return {"sourceCommit": source, "scope": "standard", "publicProtectedHardware": "enabled",
            "mixedInput": mixed, "nativeUI": {
                "artifactId": ui_id, "artifactSha256": ui_digest, "runId": run_id,
                "producerAttempt": attempt, "qualificationAttempt": run["run_attempt"],
                "specSha256": spec_digest, "protectedReceiptSha256": hashlib.sha256(protected_bytes).hexdigest(),
                "oneSendReceiptSha256": hashlib.sha256(once_bytes).hexdigest()}}


def validate_android(run, jobs, *, source, run_id):
    """Pure verification of the mandatory public Android gate from trusted GitHub metadata."""
    require(matches(run, {"id": run_id, "head_sha": source, "path": ".github/workflows/e2e-android.yml",
                          "status": "completed", "conclusion": "success"})
            and run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPO,
            "Wrong or unsuccessful Android qualification run")
    for name in ("build", "test"):
        found = [job for job in jobs if job["name"] == name]
        require(len(found) == 1 and matches(found[0], {"status":"completed","conclusion":"success",
                                                       "run_id":run_id,"head_sha":source}),
                "Android required job missing or failed")
        attempt = found[0]["run_attempt"]
        require(type(attempt) is int and attempt == run["run_attempt"], "Invalid Android job attempt")
    return {"id":run_id,"source":source,"workflow":run["path"],"conclusion":"success","runAttempt":run["run_attempt"]}


def validate_public_package_binding(signed, uploaded, *, source, tree, expected_evidence, expected_android):
    """Additional public-only checks, to be called AFTER existing IPA/signature/gate/handoff verification.
    Both package receipt marker values must be derived from verified signed Info.plist,
    not merely from build flags. expected_evidence and expected_android must be obtained
    by independently validating current pinned runs/artifacts in trusted orchestration.
    """
    require(re.fullmatch(r"[0-9a-f]{40}", source) and re.fullmatch(r"[0-9a-f]{64}", tree), "Invalid reviewed source/tree")
    require(matches(expected_evidence, {"sourceCommit":source, "scope":"standard", "publicProtectedHardware":"enabled"})
            and matches(expected_android, {"source":source,"conclusion":"success"}), "Wrong reviewed qualification scope/source")
    common = {"sourceCommit":source, "publicSourceCommit":source, "productionTreeSha256":tree,
              "keystoneScope":"standard", "publicProtectedHardware":"enabled",
              "signatureVerification":"passed","sourceMappingVerification":"passed"}
    for receipt in (signed, uploaded):
        require(matches(receipt,common), "Public protected capability missing or wrong signed source")
        q = receipt["qualification"]
        require(matches(q, {"sourceCommit":source,"publicProtectedEvidence":expected_evidence,
                            "androidGate":expected_android,"androidQualified":True}), "Signed-package qualification binding mismatch")
    require(re.fullmatch(r"[0-9a-f]{64}", signed.get("ipaSha256","")) and
            signed.get("ipaSha256") == uploaded.get("ipaSha256"), "Signed and uploaded IPA digests differ")
