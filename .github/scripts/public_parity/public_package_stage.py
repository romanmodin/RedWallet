"""Standard-only addition inside the existing signed IPA verifier, after signature/profile checks.
The extracted main Info.plist must come from the same verified package. No Apple operations.
"""
import re
from .public_handoff_policy import APP,VERSION,SOURCE,PATHS,PRODUCTION,public_marker,evidence_identity
from .receipt_policy import matches,require,strict_equal
from .gate_bundle_policy import GATES

def check_build(bundles):
    require(type(bundles) is list and len(bundles)==2 and
            {v["bundleId"] for v in bundles}=={APP,APP+".Stickers"},"Unexpected bundles")
    build=bundles[0]["build"]
    require(type(build) is str and re.fullmatch("[1-9][0-9]*",build) and
            all(matches(b,{"build":build,"version":VERSION,"architectures":["arm64"]}) for b in bundles),
            "Invalid or mixed release build numbers")
    return build

def verify_stage(main_info, package, qualification, *, scope, source, orchestration, run_id, signing_id,
                 generated_build=None, signed=None, signing_attempt=None):
    require(scope=="standard" and source==SOURCE and re.fullmatch("[0-9a-f]{40}",orchestration)
            and all(type(x) is str and re.fullmatch("[1-9][0-9]*",x) for x in (run_id,signing_id)),
            "Unexpected scope, revision or release run")
    require(matches(package,{"signatureVerification":"passed","sourceCommit":orchestration,
                            "keystoneScope":"standard","lightningNetwork":"mainnet"}) and
            re.fullmatch("[0-9a-f]{64}",package["ipaSha256"]), "Missing verified package")
    identity=evidence_identity(qualification["publicParity"])
    require(matches(qualification,{"sourceCommit":SOURCE,"androidQualified":True,"androidGate":identity["android"],
            "publicProtectedEvidence":identity["hardware"]}),"Inconsistent qualification")
    gates=qualification["gates"]
    require(len(gates)==len(GATES) and {g["id"] for g in gates}==set(GATES),"Missing or duplicated gate")
    for g in gates:
        path,_,attempt,_=GATES[g["id"]]
        require(matches(g,{"id":int(g["id"]),"workflow":".github/workflows/"+path,"runAttempt":attempt,
                           "conclusion":"success","source":SOURCE}), "Unexpected gate")
    build=check_build(package["bundles"])
    if signed is None:
        require(run_id==signing_id and generated_build==build and signing_attempt is None,
                "Wrong generated build or signing run")
    else:
        # Separate upload has a skipped build job, so its NEW_BUILD_NUMBER output is empty.
        # Verify against the independently obtained signing receipt before the IPA sets any output.
        require(run_id!=signing_id and generated_build in (None,"") and type(signing_attempt) is int
                and signing_attempt>0, "Expected a separate verified signing run")
        require(matches(signed,{"sourceRunId":signing_id,"sourceRunAttempt":signing_attempt,
            "orchestrationCommit":orchestration,"sourceCommit":SOURCE,"publicSourceCommit":SOURCE,
            "productionTreeSha256":PRODUCTION,"productionPathCount":PATHS,"signatureVerification":"passed",
            "sourceMappingVerification":"passed","ipaSha256":package["ipaSha256"],"lightningNetwork":"mainnet",
            "keystoneScope":"standard","publicProtectedHardware":"enabled","bundles":package["bundles"]}),
            "Original signing receipt mismatch")
        require(strict_equal(signed["qualification"]["publicParity"],identity)
                and strict_equal(signed["qualification"]["gates"],gates)
                and check_build(signed["bundles"])==build, "Unexpected signing evidence")
    return public_marker(main_info,requested_scope=scope,source=source,expected_build=build)
