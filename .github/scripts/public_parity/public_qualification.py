"""Public-only qualification adapter. No signing, dispatch, upload or file writes.

Call from trusted orchestration with its existing gate functions, fresh GitHub
metadata and ZIP readers. Does not accept a candidate-supplied qualification file.
"""
from datetime import datetime, timezone
import hashlib
from .gate_bundle_policy import ARTIFACTS, GATES, SOURCE, TREE, PRODUCTION, BRANCH, REPO, ts, validate
from .receipt_policy import require, matches, validate_public_evidence, validate_android
from .public_handoff_policy import PATHS, evidence_identity
from .public_ui_policy import verify_ui_receipts
from .funded_receipt_policy import validate as validate_funded
from .public_handoff_policy import verify_steps

SPEC = "e61f4c941582cd2938313f8e555c0df8d00eb617b8421a180ac3a9930a8d4b4c"
REPOSITORY_ID = 1391307944
RUN_VARIABLES = {
    "CI_RUN_ID":51817738713, "ANDROID_RUN_ID":51817738717, "IOS_RUN_ID":51817738808,
    "LND_IOS_RUN_ID":51817738893, "HARDWARE_IOS_RUN_ID":51817954786, "FUNDED_IOS_RUN_ID":51818019361,
}

def check_request(settings, mapping, git_tree, spec_bytes):
    require(matches(settings,{
        "EXPECTED_KEYSTONE_SCOPE":"standard", "SOURCE_COMMIT":SOURCE, "PUBLIC_SOURCE_COMMIT":SOURCE,
        "PRODUCTION_TREE_SHA256":PRODUCTION, "VERIFY_LND_MAINNET_IPA":"1",
        "REQUIRE_XBT_TOR_SMOKE":"1", "REQUIRE_XBT_TOR_FEE_UNIT":"1", "REQUIRE_STANDARD_HARDWARE_IOS":"1",
        **{variable:str(rid) for variable,rid in RUN_VARIABLES.items()}}), "Unexpected public settings")
    require(settings.get("VERIFY_LND_REGTEST_IPA","0")=="0", "Unexpected Lightning network")
    require(git_tree==TREE and hashlib.sha256(spec_bytes).hexdigest()==SPEC and matches(mapping,{
        "publicRepository":"https://github.com/"+REPO,"sourceCommit":SOURCE,"publicSourceCommit":SOURCE,
        "productionTreeSha256":PRODUCTION,"productionPathCount":PATHS,"sourceMappingVerification":"passed"
    }),"Source mapping or native specification changed")

def collect(metadata, archive):
    runs, jobs, artifacts, archives = {}, {}, {}, {}
    for rid, (_,_,attempt,_) in GATES.items():
        path=f"actions/runs/{rid}"
        run=metadata(path)
        require(matches(run,{"id":rid,"run_attempt":attempt,"head_sha":SOURCE,
                             "status":"completed","conclusion":"success"}) and
                matches(run["repository"],{"id":REPOSITORY_ID,"full_name":REPO}),
                "Unsuccessful or changed gate")
        page=metadata(f"{path}/attempts/{attempt}/jobs?per_page=100")
        require(matches(page,{"total_count":len(page["jobs"])}), "Incomplete attempt job list")
        runs[rid],jobs[rid]=run,page["jobs"]
    for aid, (_,_,digest) in ARTIFACTS.items():
        item=metadata(f"actions/artifacts/{aid}")
        require(matches(item,{"id":aid,"expired":False,"digest":"sha256:"+digest}) and
                type(item["size_in_bytes"]) is int and 0<item["size_in_bytes"]<=2097152 and
                ts(item["expires_at"])>datetime.now(timezone.utc),"Unavailable or expired qualification artifact")
        artifacts[aid]=item
        archives[aid]=archive(aid)
    return runs,jobs,artifacts,archives

def assemble(data, required_gates, validate_gate):
    runs,jobs,artifacts,archives=data
    identity=validate(*data)
    existing=required_gates(mainnet=True,tor_smoke=True,standard_hardware=True,tor_fee_unit=True)
    required={k:(w,names) for k,w,names in existing}
    require(len(required)==len(existing)==5 and set(required)==set(RUN_VARIABLES)-{"ANDROID_RUN_ID"},
            "Reviewed base gate policy changed")
    required["ANDROID_RUN_ID"]=(".github/workflows/e2e-android.yml",{"build","test"})
    gates=[]
    for variable,rid in RUN_VARIABLES.items():
        workflow,names=required[variable]
        gates.append(validate_gate(runs[rid],jobs[rid],SOURCE,workflow,names))
    h=RUN_VARIABLES["HARDWARE_IOS_RUN_ID"]
    f=RUN_VARIABLES["FUNDED_IOS_RUN_ID"]
    a=RUN_VARIABLES["ANDROID_RUN_ID"]
    identity["hardware"]=validate_public_evidence(runs[h],jobs[h],artifacts[17864063975],archives[17864063975],
        artifacts[17865144413],archives[17865144413],source=SOURCE,run_id=h,mixed_id=17864063975,
        mixed_digest=ARTIFACTS[17864063975][2],ui_id=17865144413,ui_digest=ARTIFACTS[17865144413][2],
        spec_digest=SPEC,verify_ui=verify_ui_receipts)
    identity["funded"]=validate_funded(runs[f],jobs[f],artifacts[17873665190],archives[17873665190],
        source=SOURCE,branch=BRANCH,run_id=f,producer_id=160288663850,build_id=160288711869,
        artifact_id=17873665190,digest=ARTIFACTS[17873665190][2])
    identity["android"]=validate_android(runs[a],jobs[a],source=SOURCE,run_id=a)
    verify_steps(jobs)
    return dict(sourceCommit=SOURCE,gates=gates,androidGate=identity["android"],androidQualified=True,
                publicProtectedEvidence=identity["hardware"],publicParity=evidence_identity(identity))

def recheck(data,metadata):
    runs,_,artifacts,_=data
    for rid,original in runs.items():
        latest=metadata(f"actions/runs/{rid}")
        require(matches(latest,{k:original[k] for k in (
            "id","head_sha","head_branch","event","path","run_attempt","status","conclusion","updated_at")})
            and all(matches(latest[k],{"id":REPOSITORY_ID,"full_name":REPO})
                    for k in ("repository","head_repository")), "Gate changed during verification")
    for aid,original in artifacts.items():
        latest=metadata(f"actions/artifacts/{aid}")
        require(matches(latest,{k:original[k] for k in (
            "id","name","digest","size_in_bytes","expired","expires_at","created_at","workflow_run")})
            and ts(latest["expires_at"])>datetime.now(timezone.utc),"Artifact changed during verification")

def qualify(*,settings,mapping,git_tree,spec_bytes,metadata,archive,required_gates,validate_gate):
    check_request(settings,mapping,git_tree,spec_bytes)
    data=collect(metadata,archive)
    result=assemble(data,required_gates,validate_gate)
    recheck(data,metadata)
    return dict(result,verifiedAt=datetime.now(timezone.utc).isoformat())
