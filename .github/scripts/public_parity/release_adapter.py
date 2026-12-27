"""Additional checks for the standard app in the trusted main workflow only."""
from pathlib import Path
import re
import subprocess

from .gate_bundle_policy import ARTIFACTS, GATES, REPO, SOURCE, TREE
from .public_qualification import qualify
from .public_package_stage import verify_stage, check_build
from .public_handoff_policy import verify_link
from .receipt_policy import strict_json, require, strict_equal

ALLOWED = {f"actions/runs/{rid}" for rid in GATES}
ALLOWED.update(f"actions/runs/{rid}/attempts/{gate[2]}/jobs?per_page=100"
               for rid, gate in GATES.items())
ALLOWED.update(f"actions/artifacts/{aid}" for aid in ARTIFACTS)
RELEASE = "build-ios-approved-source.yml"


def public_requested(env):
    """Preserve unrelated tools and internal signing. Reject ambiguous release contexts."""
    scope = env.get("EXPECTED_KEYSTONE_SCOPE")
    pinned = SOURCE in (env.get("SOURCE_COMMIT"), env.get("PUBLIC_SOURCE_COMMIT"))
    if scope == "standard":
        return True
    require(not pinned, "Public source requires standard scope")
    if scope == "internal-testing":
        return False
    require(scope is None and f"/{RELEASE}@" not in env.get("GITHUB_WORKFLOW_REF", "")
            and not env.get("ANDROID_RUN_ID"), "Missing or unknown release scope")
    return False


def context(env):
    require(env["GITHUB_REPOSITORY"] == REPO and env["GITHUB_EVENT_NAME"] == "workflow_dispatch"
            and env["GITHUB_REF"] == "refs/heads/main"
            and env["GITHUB_JOB"] in ("build", "testflight-upload")
            and env["GITHUB_WORKFLOW_REF"] == f"{REPO}/.github/workflows/{RELEASE}@refs/heads/main"
            and env["GITHUB_WORKFLOW_SHA"] == env["GITHUB_SHA"]
            and re.fullmatch(r"[a-f0-9]{40}", env["GITHUB_SHA"])
            and env["EXPECTED_KEYSTONE_SCOPE"] == "standard"
            and env["SOURCE_COMMIT"] == env["PUBLIC_SOURCE_COMMIT"] == SOURCE,
            "Unexpected public workflow context")
    for name in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"):
        require(re.fullmatch(r"[1-9][0-9]*", env[name]), "Expected a positive run and attempt")


def qualification(env, required_gates, validate_gate, read_api):
    """Call after main's mapping step. read_api must return bounded bytes for a trusted GET path."""
    context(env)
    def metadata(path):
        require(path in ALLOWED, "Unreviewed API request")
        return strict_json(read_api(f"repos/{REPO}/{path}"))

    def archive(aid):
        require(type(aid) is int and aid in ARTIFACTS, "Unreviewed artifact")
        return read_api(f"repos/{REPO}/actions/artifacts/{aid}/zip")

    def git(*args):
        return subprocess.check_output(["git", *args])
    require(git("rev-parse", "HEAD").decode().strip() == SOURCE, "Unexpected checkout")
    tree = git("rev-parse", "HEAD^{tree}").decode().strip()
    require(tree == TREE, "Unexpected tree")
    spec = git("show", "HEAD:tests/e2e/standard-hardware-native.spec.ts")
    mapping = strict_json(Path("reviewed-source-verification.json").read_bytes())
    return qualify(settings=env, mapping=mapping, git_tree=tree, spec_bytes=spec, metadata=metadata,
                   archive=archive, required_gates=required_gates, validate_gate=validate_gate)


def signing_attempt_number(env):
    value = env.get("SIGNING_RUN_ATTEMPT")
    require(isinstance(value, str) and re.fullmatch(r"[1-9][0-9]*", value), "Invalid signing attempt")
    return int(value)


def package_fields(env, info, package, verified, original=None):
    """Before IPA verifier writes any build outputs. Original is only present on separate upload."""
    context(env)
    stage = env["GITHUB_JOB"]
    run = env["GITHUB_RUN_ID"]
    require(stage in ("build", "testflight-upload"), "Invalid package stage")
    signing = stage == "build"
    require(signing == (original is None), "Missing or unexpected original receipt")
    if signing:
        require(not env.get("SIGNING_RUN_ID") and not env.get("SIGNING_RUN_ATTEMPT"),
                "Signing must not reuse a previous run")
    return verify_stage(info, package, verified, scope=env["EXPECTED_KEYSTONE_SCOPE"],
                        source=SOURCE, orchestration=env["GITHUB_SHA"], run_id=run,
                        signing_id=run if signing else env["SIGNING_RUN_ID"],
                        generated_build=env.get("NEW_BUILD_NUMBER"), signed=original,
                        signing_attempt=None if signing else signing_attempt_number(env))


def verify_upload(env, original, linked, verified):
    """Call only after existing link_receipts and before writing the upload receipt."""
    context(env)
    require(env["GITHUB_JOB"] == "testflight-upload", "Wrong stage")
    require(strict_equal(linked["qualification"], verified), "Upload qualification changed")
    verify_link(original, linked, verified_bundle=verified["publicParity"],
                orchestration=env["GITHUB_SHA"], signing_id=env["SIGNING_RUN_ID"],
                signing_attempt=signing_attempt_number(env), upload_id=env["GITHUB_RUN_ID"],
                upload_attempt=int(env["GITHUB_RUN_ATTEMPT"]), expected_build=check_build(original["bundles"]))


def github_read(path):
    """Read only fixed API resources via the workflow's read-only GitHub CLI session."""
    from threading import Timer
    prefix = f"repos/{REPO}/"
    require(path.startswith(prefix), "Unexpected repository")
    suffix = path[len(prefix):]
    require(suffix in ALLOWED or suffix in {f"actions/artifacts/{aid}/zip" for aid in ARTIFACTS},
            "Unexpected evidence request")
    limit = 2 * 1024 * 1024
    with subprocess.Popen(["gh", "api", "--hostname", "github.com", "--method", "GET", path],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        timeout = Timer(60, proc.kill)
        timeout.start()
        try:
            data = proc.stdout.read(limit + 1)
            require(0 < len(data) <= limit, "Missing or oversized GitHub response")
            require(proc.wait(timeout=10) == 0, "GitHub evidence unavailable")
            return data
        finally:
            timeout.cancel()
            if proc.poll() is None:
                proc.kill()


def checked_fields(env, main_info, package):
    verified = strict_json(Path("ios-release-gates.json").read_bytes())
    original = None
    if env["GITHUB_JOB"] == "testflight-upload":
        original = strict_json(Path("signing-receipt/ios-ipa-verification.json").read_bytes())
    return package_fields(env, main_info, package, verified, original)
