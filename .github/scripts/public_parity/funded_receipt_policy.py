"""Offline public parity funded qualification evidence checks, not release authorization."""
import hashlib
import io
import re
import zipfile
from .receipt_policy import require, matches, strict_json

PREFIX = "ios-rbf-segwit/"
NATIVE = PREFIX + "native-receipt.json"
BACKEND = PREFIX + "backend-receipt.json"
FILES = {NATIVE, BACKEND, PREFIX + "fulcrum.log", PREFIX + "knots.log"}
UPLOAD_STEP = "Run actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a"

def check_receipts(native, backend, source):
    require(matches(native, {"sourceCommit":source, "platform":"ios", "format":"segwit", "stage":"rbf",
        "continuousAcceptance":False, "hostedNativeUi":True, "physicalPhone":False, "coldDeviceInteroperability":False,
        "checkpointAdapted":True, "verboseAddressLabelsAdapted":True, "confirmations":2,
        "highFeeDeclineBlockedBroadcast":True, "decodedReviewVerified":True}), "Native funded receipt scope/result mismatch")
    ids = [native.get(k) for k in ("original","replacement")]
    require(all(isinstance(v,str) and re.fullmatch(r"[0-9a-f]{64}",v) for v in ids)
        and ids[0] != ids[1], "Synthetic replacement not distinct/valid")
    require(type(native.get("height")) is int and native["height"] >= 152, "Missing confirmed regtest height")
    require(matches(backend, {"schemaVersion":1,"sourceCommit":source,"cleanupComplete":True,
        "chain":"regtest","checkpointAdapted":True,"blake2bHeight":150}), "Wrong or incomplete isolated backend")
    require(isinstance(backend.get("unansweredMethods"),dict) and
        all(type(v) is int and v==0 for v in backend["unansweredMethods"].values()), "Unanswered backend requests")
    funding=backend.get("fundingTxids")
    require(isinstance(funding,list) and len(funding)==2 and
        all(isinstance(v,str) and re.fullmatch(r"[0-9a-f]{64}",v) for v in funding) and len(set(funding))==2,
        "Missing synthetic funding evidence")
    t=backend.get("transport",{})
    require(type(t.get("tcpAccepted")) is int and t["tcpAccepted"]>=1 and
        type(t.get("tlsHandshakesCompleted")) is int and t["tlsHandshakesCompleted"]>=1,
        "Backend transport not exercised")

def validate(run,jobs,artifact,archive,*,source,branch,run_id,producer_id,build_id,artifact_id,digest):
    # Caller must also validate full exact-source run/path and latest attempts with trusted API.
    # This function rejects incomplete result/step/archive evidence, even for a green run.
    require(matches(run,{"id":run_id,"name":"Native BIP84 RBF iOS","status":"completed","conclusion":"success"}),"Wrong funded gate")
    for name,job_id,steps in [
      ("build",build_id,("Build iOS simulator app","Upload simulator app")),
      ("Native ios (rbf)",producer_id,("Prepare isolated backend","Run native stage rbf",UPLOAD_STEP))]:
        found=[job for job in jobs if job.get("name")==name]
        require(len(found)==1 and matches(found[0],{"id":job_id,"run_id":run_id,"status":"completed","conclusion":"success"}),
           "Mandatory funded job failed, duplicated or missing")
        for step in steps:
            require([s.get("conclusion") for s in found[0].get("steps",[]) if s.get("name")==step]==["success"],
                "Mandatory funded step missing or unsuccessful")
    require(matches(artifact,{"id":artifact_id,"name":"native-lifecycle-ios-rbf-evidence","expired":False,
        "digest":"sha256:"+digest,"size_in_bytes":len(archive)}) and
        matches(artifact.get("workflow_run",{}),{"id":run_id,"head_sha":source,"head_branch":branch}),
        "Wrong source/metadata for funded evidence")
    require(len(archive)<=2*1024*1024 and hashlib.sha256(archive).hexdigest()==digest,"Funded archive digest mismatch")
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        entries=z.infolist()
        require(len(entries)==len(FILES) and set(z.namelist())==FILES and
            all(i.file_size<=2*1024*1024 for i in entries) and z.testzip() is None,
            "Unexpected or corrupted funded archive contents")
        n,b=z.read(NATIVE),z.read(BACKEND)
    require(len(n)<=65536 and len(b)<=65536,"Receipt exceeds expected bound")
    check_receipts(strict_json(n),strict_json(b),source)
    return {"sourceCommit":source,"runId":run_id,"producerJobId":producer_id,"buildJobId":build_id,
        "artifactId":artifact_id,"artifactSha256":digest,"nativeReceiptSha256":hashlib.sha256(n).hexdigest(),
        "backendReceiptSha256":hashlib.sha256(b).hexdigest(),"isolatedRegtest":True,"stage":"rbf",
        "confirmations":2,"continuousAcceptance":False,"physicalPhone":False}
