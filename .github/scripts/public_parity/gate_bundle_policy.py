"""Bind the six required public parity runs and actual receipt archives.
No signing, upload, release authorization, or credential access.
"""
from datetime import datetime
from .receipt_policy import require, matches, REPO
from .receipt_policy import strict_json
import hashlib
import io
import zipfile

SOURCE = "f6a7acd3c02ccb9ccc34766e15563c748d649670"
TREE = "53e78c24dd4380d4a185b83f960881319be23854"
PRODUCTION = "4cda176eb984885c959ca685da2ce0e832212020553a7066dced401711a41e56"
BRANCH = "release/ios-combined-lightning-public-protected-explorer-20261227"
GATES = {
    52218254588: ("ci.yml", "pull_request", 1, {"lint":161477852205,"unit":161477851687}),
    52218254675: ("e2e-android.yml", "pull_request", 3, {"build":161489454525,"test":161489453207}),
    52218254615: ("e2e-ios.yml", "pull_request", 1, {"build":161477857723,"test":161509541599}),
    52218254598: ("xbt-lnd-ios.yml", "pull_request", 2, {"tor-fee-unit":161487828680,"regtest (payments)":161487793026,"regtest (wallet)":161487836997,"public-sync":161487790514,"release-policy":161487792246,"tor-smoke":161487827019}),
    52218334633: ("standard-hardware-ios.yml", "workflow_dispatch", 1, {"build":161478116412,"Watch-only signing on iOS simulator":161512471975}),
    52218353507: ("native-bip84-rbf-ios.yml", "workflow_dispatch", 8, {"build":161655440458,"Native ios (rbf)":161660648165}),
}
ARTIFACTS = {
    18023142571: (52218334633, "build", "6000f24bc2e91669d7a0765b2f8193cf7dea04d995fbfa998b4dc701af4b6136"),
    18025460877: (52218334633, "Watch-only signing on iOS simulator", "765957361d79d8328832765646f262277a4591f7dd928f3318eab335fb00d486"),
    18044240586: (52218353507, "Native ios (rbf)", "4b665bbb987ae590360784a6bb3bb7d3cce88a41187fdc635f78a41f90a8f428"),
}
def ts(s):
    t = datetime.fromisoformat(s.replace("Z","+00:00"))
    require(t.tzinfo is not None, "Timestamp lacks timezone")
    return t

def validate(runs,jobs,artifacts,archives):
    require(set(runs)==set(jobs)==set(GATES), "Missing or unexpected qualification gate")
    require(set(artifacts)==set(archives)==set(ARTIFACTS), "Missing or unexpected receipt artifact")
    out = []
    for run_id,(workflow,event,attempt,expected_jobs) in GATES.items():
        run = runs[run_id]
        require(matches(run,{"id":run_id,"head_sha":SOURCE,"head_branch":BRANCH,"path":".github/workflows/"+workflow,
            "event":event,"run_attempt":attempt,"status":"completed","conclusion":"success"}), "Unreviewed source, workflow or current run attempt")
        require(run["repository"]["full_name"]==run["head_repository"]["full_name"]==REPO and
                run["repository"]["id"]==run["head_repository"]["id"], "Unrecognized repository")
        batch=jobs[run_id]
        require(len(batch)==len(expected_jobs) and {j["name"] for j in batch}==set(expected_jobs), "Job set missing, duplicated or unexpected")
        for job in batch:
            require(matches(job,{"id":expected_jobs[job["name"]],"head_sha":SOURCE,"run_id":run_id,"run_attempt":attempt,
                "status":"completed","conclusion":"success"}), "Wrong or non-current required job")
        out.append({"runId":run_id,"workflow":workflow,"runAttempt":attempt,"jobIds":list(expected_jobs.values())})
    for aid,(rid,name,digest) in ARTIFACTS.items():
        a,b=artifacts[aid],archives[aid]
        repo=runs[rid]["repository"]["id"]
        j=next(j for j in jobs[rid] if j["name"]==name)
        require(matches(a,{"id":aid,"digest":"sha256:"+digest,"expired":False,"size_in_bytes":len(b)}) and
          matches(a["workflow_run"],{"id":rid,"head_sha":SOURCE,"head_branch":BRANCH,"repository_id":repo,"head_repository_id":repo}), "Wrong or expired artifact metadata")
        require(ts(j["started_at"])<=ts(a["created_at"])<=ts(j["completed_at"]), "Artifact not produced during required job")
        require(hashlib.sha256(b).hexdigest()==digest and len(b)<=2*1024*1024, "Artifact bytes mismatch")
        with zipfile.ZipFile(io.BytesIO(b)) as z:
            require(len(z.namelist())==len(set(z.namelist())) and len(z.namelist())<=4 and
                    all(x.file_size<=2*1024*1024 for x in z.infolist()) and z.testzip() is None, "Archive invalid")
            for n in z.namelist():
                if n.endswith(".json"):
                    strict_json(z.read(n))
    return {"sourceCommit":SOURCE,"gitTree":TREE,"productionTreeSha256":PRODUCTION,"gates":out,
            "artifacts":[{"artifactId":a,"sha256":v[2]} for a,v in ARTIFACTS.items()]}
