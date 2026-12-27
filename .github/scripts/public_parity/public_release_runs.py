"""Public release evidence validation. No network, credentials, publication or release authorization.
The caller supplies current GitHub run, attempt, job and artifact records independently
of receipt contents. Use after existing verifier checks, never instead of them.
"""
import re
import io
import hashlib
import zipfile
from .receipt_policy import strict_json
from .receipt_policy import strict_equal
from .gate_bundle_policy import REPO, ts
from .receipt_policy import matches, require
from .public_handoff_policy import verify_link

FLOW = ".github/workflows/build-ios-approved-source.yml"
BUILD = "build"
UPLOAD = "testflight-upload"
RECEIPTS = {BUILD:"ios-build-verification", UPLOAD:"ios-ipa-verification"}
COMMON = ("Checkout Project", "Checkout trusted verification tools")
QUALIFY = "Verify exact-source iOS qualification"
VERIFY = "Verify signed iPhone package"
STEPS = {
    BUILD: COMMON + ("Verify approved source", QUALIFY, "Validate certificate verification commands",
        "Validate signing configuration", "Enable the qualified embedded public XBT node",
        "Generate Build Number Based on Timestamp", "Set Build Number", "Build App", VERIFY,
        "Encrypt private tester package", "Save encrypted tester package", "Save signing verification receipt",
        "Delete Temporary Keychain"),
    UPLOAD: COMMON + ("Verify reviewed upload source", QUALIFY, "Validate source release run",
        "Download original signing receipt", "Download IPA from Artifact", "Authenticate and decrypt tester package",
        VERIFY, "Verify the upload matches the signed package", "Save package verification receipt",
        "Verify IPA Path Before Upload", "Upload to TestFlight", "Remove upload credential"),
}

def inspect_stage(stage, run, page, artifacts, *, orchestration, run_id, attempt):
    require(stage in STEPS and re.fullmatch("[0-9a-f]{40}", orchestration)
            and isinstance(run_id,str) and re.fullmatch("[1-9][0-9]*", run_id)
            and type(attempt) is int and attempt > 0, "Invalid stage pins")
    rid = int(run_id)
    repo_id = run["repository"]["id"]
    require(type(repo_id) is int and repo_id > 0 and all(
        matches(run[key], {"id":repo_id, "full_name":REPO}) for key in ("repository","head_repository")),
        "Wrong source repository")
    require(matches(run, {"id":rid, "head_sha":orchestration, "head_branch":"main", "event":"workflow_dispatch",
        "path":FLOW, "run_attempt":attempt, "status":"completed", "conclusion":"success"}), "Unverified run")
    jobs = page["jobs"]
    require(matches(page, {"total_count":2}) and len(jobs)==2 and
            {j["name"] for j in jobs}==set(STEPS) and len({j["id"] for j in jobs})==2,
            "Expected exactly one build and one upload job")
    for job in jobs:
        require(type(job["id"]) is int and job["id"]>0 and
                matches(job,{"run_id":rid,"head_sha":orchestration,"run_attempt":attempt,"status":"completed",
                             "conclusion":"success" if job["name"]==stage else "skipped"}),
                "Wrong attempt or mixed dispatch")
    active = next(j for j in jobs if j["name"]==stage)
    previous = 0
    for name in STEPS[stage]:
        found = [s for s in active["steps"] if s["name"]==name]
        require(len(found)==1 and matches(found[0],{"status":"completed","conclusion":"success"}),
                "Missing, duplicated or unsuccessful release step")
        number=found[0]["number"]
        require(type(number) is int and number>previous, "Invalid release step order")
        previous=number
    require(matches(artifacts,{"total_count":len(artifacts["artifacts"])}), "Incomplete artifact page")
    receipt = [a for a in artifacts["artifacts"] if a["name"]==RECEIPTS[stage]]
    require(len(receipt)==1, "Missing or ambiguous stage receipt")
    a = receipt[0]
    require(type(a["id"]) is int and a["id"]>0 and type(a["size_in_bytes"]) is int
            and 0<a["size_in_bytes"]<=262144 and a["expired"] is False
            and re.fullmatch("sha256:[0-9a-f]{64}", a["digest"]) and matches(a["workflow_run"],{
                "id":rid,"repository_id":repo_id,"head_repository_id":repo_id,"head_sha":orchestration,
                "head_branch":"main"}), "Unexpected release receipt metadata")
    require(ts(active["started_at"])<=ts(a["created_at"])<=ts(active["completed_at"]),
            "Receipt outside producer attempt")
    return a

def check_pair(signing, upload, *, orchestration, signing_id, signing_attempt, upload_id, upload_attempt):
    require(signing_id!=upload_id, "Combined dispatch disallowed")
    a = inspect_stage(BUILD,*signing,orchestration=orchestration,run_id=signing_id,attempt=signing_attempt)
    b = inspect_stage(UPLOAD,*upload,orchestration=orchestration,run_id=upload_id,attempt=upload_attempt)
    require(a["id"]!=b["id"] and a["digest"]!=b["digest"] and
            signing[0]["repository"]["id"]==upload[0]["repository"]["id"] and
            ts(signing[0]["updated_at"])<=ts(upload[0]["created_at"]), "Conflicting release provenance")
    return a,b

def load_receipt(metadata, raw, *, expected_bytes=None):
    require(type(raw) is bytes and len(raw)==metadata["size_in_bytes"]<=262144 and
            "sha256:"+hashlib.sha256(raw).hexdigest()==metadata["digest"],"Receipt ZIP mismatch")
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        require(z.namelist()==["ios-ipa-verification.json"] and
                z.infolist()[0].file_size<=1048576, "Unexpected verification receipt contents")
        body = z.read(z.infolist()[0])
        if expected_bytes is not None:
            require(type(expected_bytes) is bytes and body == expected_bytes,
                    "Downloaded receipt bytes differ from reviewed archive")
        receipt = strict_json(body)
        require(type(receipt) is dict,"Invalid receipt")
        return receipt

def check_publication(signing, upload, *, signed_zip, upload_zip, uploaded_receipt,
                      verified_bundle, expected_build, reviewed_ipa, reviewed_archives, **pins):
    a,b=check_pair(signing,upload,**pins)
    require(strict_equal(reviewed_archives,[[v["id"],v["digest"]] for v in (a,b)]),
            "Unreviewed stage artifacts")
    signed,linked=load_receipt(a,signed_zip),load_receipt(b,upload_zip)
    require(signed["ipaSha256"]==reviewed_ipa and strict_equal(uploaded_receipt,linked),
            "Unreviewed IPA or unexpected publisher input")
    verify_link(signed,linked,verified_bundle=verified_bundle,expected_build=expected_build,**pins)
