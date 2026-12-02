#!/usr/bin/env python3
"""Reject artifacts from forks, unexpected workflows, branches or commits."""
from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def validate_source(source, mode, repository, branch, commit):
    workflow = {
        "release": ".github/workflows/build-ios-release-pullrequest.yml",
        "simulator": ".github/workflows/e2e-ios.yml",
    }[mode]
    assert source["repository"]["full_name"] == repository, "Wrong source repository"
    assert source.get("head_repository", {}).get("full_name") == repository, "Fork source is not allowed"
    assert source["path"] == workflow, "Wrong source workflow"
    assert source["status"] == "completed", "Source run must have completed"
    assert source["event"] in ("push", "workflow_dispatch"), "PR artifacts are not allowed"
    assert source["head_branch"] == branch, "Wrong source branch"
    assert re.fullmatch(r"[0-9a-f]{40}", source["head_sha"]), "Invalid source commit"
    if mode == "release":
        assert source["event"] == "workflow_dispatch", "Release must have been explicitly dispatched"
        assert source["conclusion"] == "success", "Source release must have succeeded"
        assert branch == "main" and source["head_sha"] == commit, "Source release must match the approved commit"
    return source["head_sha"]


def simulator_lightning_variant(jobs, required, created_at):
    def instant(timestamp):
        return datetime.fromisoformat(timestamp.replace("Z", "+00:00"))

    created = instant(created_at)
    builds = [
        job for job in jobs if job["name"] == "build" and any(
            step["name"] == "Upload simulator app" and step["conclusion"] == "success"
            and instant(step["started_at"]) <= created <= instant(step["completed_at"])
            for step in job["steps"]
        )
    ]
    if len(builds) != 1 or builds[0]["conclusion"] != "success":
        raise ValueError("Expected one successful simulator build")
    steps = builds[0]["steps"]
    uploaded = [s["conclusion"] for s in steps if s["name"] == "Upload simulator app"]
    variant = [s["conclusion"] for s in steps if s["name"] == "Enable the iOS 16 Lightning regtest variant"]
    if uploaded != ["success"] or variant not in (["success"], ["skipped"]):
        raise ValueError("Simulator build lacks definitive variant or upload evidence; build a fresh artifact")
    if required and variant == ["skipped"]:
        raise ValueError("This branch requires a Lightning simulator artifact; build a fresh artifact")
    return variant[0]


def diagnostic_upload_time(log, artifact):
    # The API rounds creation and step-end times independently. Use the upload
    # action's own timestamp only when the same step identifies the exact bytes.
    lines = [line.split("\t", 2)[2] for line in log.splitlines()
             if line.startswith("build\tUpload simulator app\t")]
    digest = artifact["digest"]
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise ValueError("Invalid artifact digest")
    expected = "SHA256 digest of uploaded artifact is " + digest.split(":")[1]
    end = "Artifact bluewallet-ios-app successfully finalized. Artifact ID " + str(artifact["id"])
    receipts = [line.split(" ", 1)[0] for line in lines if line.partition(" ")[2] == end]
    if len(receipts) != 1 or sum(line.partition(" ")[2] == expected for line in lines) != 1:
        raise ValueError("Missing unique job-level artifact ID and digest")
    finalized = datetime.fromisoformat(receipts[0].replace("Z", "+00:00"))
    created = datetime.fromisoformat(artifact["created_at"].replace("Z", "+00:00"))
    if abs((created - finalized).total_seconds()) > 1:
        raise ValueError("Artifact creation time conflicts with producer log")
    return finalized.replace(microsecond=0).isoformat()


def main():
    mode, run_id = sys.argv[1:]
    assert run_id.isdecimal(), "Source run must be numeric"
    repository = os.environ["GITHUB_REPOSITORY"]
    source = json.loads(subprocess.check_output(["gh", "api", f"repos/{repository}/actions/runs/{run_id}"]))
    commit = validate_source(source, mode, repository, os.environ["GITHUB_REF_NAME"], os.environ["GITHUB_SHA"])
    if mode == "simulator":
        endpoint = f"repos/{repository}/actions/runs/{run_id}"
        artifacts = json.loads(subprocess.check_output(["gh", "api", endpoint + "/artifacts?name=bluewallet-ios-app"]))
        eligible = [a for a in artifacts["artifacts"] if a["name"] == "bluewallet-ios-app" and not a["expired"]]
        if len(eligible) != 1:
            raise ValueError("Expected one available simulator artifact")
        artifact = eligible[0]
        if artifact["workflow_run"]["id"] != int(run_id) or artifact["workflow_run"]["head_sha"] != commit:
            raise ValueError("Simulator artifact source differs from the verified run")
        pages = json.loads(subprocess.check_output([
            "gh", "api", "--paginate", "--slurp", endpoint + "/jobs?filter=all&per_page=100",
        ]))
        jobs = [job for page in pages for job in page["jobs"]]
        created_at = artifact["created_at"]
        if os.environ.get("GITHUB_REF_NAME") == "qa/sha256-native-01c3bd7":
            builds = [job for job in jobs if job["name"] == "build"]
            if len(builds) != 1 or builds[0]["conclusion"] != "success":
                raise ValueError("Ambiguous diagnostic simulator producer")
            log = subprocess.check_output(["gh", "run", "view", run_id, "-R", repository,
                                           "--job", str(builds[0]["id"]), "--log"], text=True)
            created_at = diagnostic_upload_time(log, artifact)
        variant = simulator_lightning_variant(jobs, os.environ.get("LIGHTNING_VARIANT_REQUIRED") == "true", created_at)
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print(f"lightning_variant={variant}", file=output)
            print(f"artifact_id={int(artifact['id'])}", file=output)
        Path("simulator-source.txt").write_text(commit + "\n")
    else:
        with open(os.environ["GITHUB_ENV"], "a") as output:
            output.write("LATEST_COMMIT_MESSAGE=Source commit: " + commit + "\n")
            output.write("BRANCH_NAME=" + source["head_branch"] + "\n")
    print("Verified source commit:", commit)


if __name__ == "__main__":
    main()
