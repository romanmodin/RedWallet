"""Preflight for the separate public publisher. No Apple calls or credential access."""
from datetime import datetime, timezone
import re

from .gate_bundle_policy import REPO, ts
from .public_qualification import REPOSITORY_ID, collect, assemble, recheck
from .public_release_runs import check_pair, check_publication, load_receipt
from .receipt_policy import require, strict_equal, matches, strict_json


def preflight(*, read, approved, uploaded, uploaded_bytes, required_gates, validate_gate, link_receipts):
    """Use only reviewed constants for approved. Read bounded bytes from this repository."""
    pins = {k: approved[k] for k in (
        "signing_id", "signing_attempt", "upload_id", "upload_attempt", "orchestration"
    )}
    require(pins["signing_id"] != pins["upload_id"], "Expected separate release runs")

    def api(path):
        return strict_json(read(f"repos/{REPO}/{path}"))

    def archive(aid):
        require(type(aid) is int and aid > 0, "Expected a numeric artifact ID")
        return read(f"repos/{REPO}/actions/artifacts/{aid}/zip")

    def stage(name):
        rid, attempt = pins[name + "_id"], pins[name + "_attempt"]
        require(isinstance(rid, str) and re.fullmatch("[1-9][0-9]*", rid)
                and type(attempt) is int and attempt > 0, "Invalid release run")
        path = f"actions/runs/{rid}"
        run = api(path)
        require(matches(run["repository"], {"id": REPOSITORY_ID, "full_name": REPO}),
                "Unexpected repository identity")
        return (run, api(f"{path}/attempts/{attempt}/jobs?per_page=100"),
                api(f"{path}/artifacts?per_page=100"))

    first, second = stage("signing"), stage("upload")
    receipts = check_pair(first, second, **pins)
    require(strict_equal(approved["reviewed_archives"], [[a["id"], a["digest"]] for a in receipts]),
            "Unreviewed release receipt")
    for item in receipts:
        require(ts(item["expires_at"]) > datetime.now(timezone.utc), "Expired release evidence")
    signed_zip, upload_zip = [archive(a["id"]) for a in receipts]
    signed = load_receipt(receipts[0], signed_zip)
    require(type(uploaded_bytes) is bytes, "Missing downloaded upload receipt")
    linked = load_receipt(receipts[1], upload_zip, expected_bytes=uploaded_bytes)
    require(strict_equal(uploaded, linked), "Publisher receipt differs from the upload archive")
    from .gate_bundle_policy import SOURCE
    expected = link_receipts(signed, linked, pins["signing_id"], pins["upload_id"], SOURCE,
                             pins["orchestration"], pins["signing_attempt"], pins["upload_attempt"])
    require(strict_equal(expected, linked), "Existing receipt handoff mismatch")
    data = collect(api, archive)
    verified = assemble(data, required_gates, validate_gate)
    for package in (signed, linked):
        actual = package["qualification"]
        require(set(actual) == set(verified) | {"verifiedAt"} and matches(actual, verified),
                "Qualification differs from current six-gate evidence")
        ts(actual["verifiedAt"])
    check_publication(first, second, signed_zip=signed_zip, upload_zip=upload_zip,
                      uploaded_receipt=uploaded, verified_bundle=verified["publicParity"],
                      expected_build=approved["expected_build"], reviewed_ipa=approved["reviewed_ipa"],
                      reviewed_archives=approved["reviewed_archives"], **pins)
    recheck(data, api)
    for original, item in zip((first[0], second[0]), receipts):
        latest = api(f"actions/runs/{original['id']}")
        require(matches(latest, {key: original[key] for key in (
            "id", "head_sha", "head_branch", "event", "path", "run_attempt", "status", "conclusion", "updated_at"
        )}) and all(matches(latest[k], {"id": REPOSITORY_ID, "full_name": REPO})
                    for k in ("repository", "head_repository")), "Release changed during verification")
        current = api(f"actions/artifacts/{item['id']}")
        require(matches(current, {key: item[key] for key in (
            "id", "name", "digest", "size_in_bytes", "expired", "expires_at", "created_at", "workflow_run"
        )}) and ts(current["expires_at"]) > datetime.now(timezone.utc), "Release evidence changed")
