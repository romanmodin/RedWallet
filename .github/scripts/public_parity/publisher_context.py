"""Validate the public publisher context and receipt before any Apple access."""
from pathlib import Path
import re
import runpy

from .gate_bundle_policy import REPO, SOURCE, PRODUCTION, ARTIFACTS
from .publication import preflight
from .release_adapter import ALLOWED
from .receipt_policy import require, matches, strict_json

WORKFLOW = ".github/workflows/publish-redwallet-public-beta.yml"
RECEIPT = "upload-receipt/ios-ipa-verification.json"


def approved_paths(pins):
    paths = set(ALLOWED)
    for name in ("signing", "upload"):
        rid, attempt = pins[name+"_id"], pins[name+"_attempt"]
        require(isinstance(rid, str) and re.fullmatch("[1-9][0-9]*", rid)
                and type(attempt) is int and attempt > 0, "Unexpected release dispatch")
        run = "actions/runs/" + rid
        paths.update([run, run + f"/attempts/{attempt}/jobs?per_page=100", run + "/artifacts?per_page=100"])
    archives = pins["reviewed_archives"]
    require(isinstance(archives, list) and len(archives) == 2, "Two reviewed receipt archives required")
    ids = set(ARTIFACTS)
    for aid, digest in archives:
        require(type(aid) is int and aid > 0 and aid not in ids and re.fullmatch("sha256:[a-f0-9]{64}", digest),
                "Invalid reviewed archive")
        ids.add(aid)
    for aid in ids:
        paths.add(f"actions/artifacts/{aid}")
        paths.add(f"actions/artifacts/{aid}/zip")
    return {f"repos/{REPO}/{item}" for item in paths}


def verify_publisher(env, pins, read):
    root = Path(env["GITHUB_WORKSPACE"])
    sha = env["GITHUB_SHA"]
    require(root.is_absolute() and re.fullmatch("[a-f0-9]{40}", sha)
            and env["GITHUB_REPOSITORY"] == REPO and env["GITHUB_JOB"] == "publish"
            and env["GITHUB_REF"] == "refs/heads/main" and env["GITHUB_EVENT_NAME"] == "workflow_dispatch"
            and env["GITHUB_WORKFLOW_REF"] == f"{REPO}/{WORKFLOW}@refs/heads/main"
            and env["GITHUB_WORKFLOW_SHA"] == sha
            and env["UPLOAD_RUN_ID"] == pins["upload_id"]
            and env["UPLOAD_RECEIPT_PATH"] == str(root / RECEIPT),
            "Unexpected public publisher context")
    path = root / RECEIPT
    require(path.resolve() == root.resolve() / RECEIPT and path.is_file()
            and 0 < path.stat().st_size <= 1048576, "Unexpected publisher input")
    def read_input():
        require(path.resolve() == root.resolve() / RECEIPT and path.is_file(), "Unexpected receipt path")
        with path.open("rb") as stream:
            data = stream.read(1048577)
        require(0 < len(data) <= 1048576, "Invalid receipt length")
        return data

    initial = read_input()
    receipt = strict_json(initial)
    require(matches(receipt, {"publicSourceCommit": SOURCE, "sourceCommit": SOURCE,
                              "productionTreeSha256": PRODUCTION, "keystoneScope": "standard",
                              "publicProtectedHardware": "enabled", "ipaSha256": pins["reviewed_ipa"],
                              "uploadRunId": pins["upload_id"]}), "Unapproved release")
    paths = approved_paths(pins)

    def bounded(p):
        require(p in paths, "Unapproved publisher request")
        data = read(p)
        require(type(data) is bytes and 0 < len(data) <= 2097152, "Invalid publisher response")
        return data

    tools = Path(__file__).resolve().parent.parent
    gates = runpy.run_path(str(tools / "verify-ios-release-gates.py"))
    linker = runpy.run_path(str(tools / "link-ios-upload-receipt.py"))
    preflight(read=bounded, approved=pins, uploaded=receipt, uploaded_bytes=initial,
              required_gates=gates["required_gates"],
              validate_gate=gates["validate_gate"], link_receipts=linker["link_receipts"])
    require(read_input() == initial, "Publisher input changed during verification")
    return initial
