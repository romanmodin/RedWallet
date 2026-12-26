"""Bind the six required public parity runs and actual receipt archives.
No signing, upload, release authorization, or credential access.
"""
from datetime import datetime
from .receipt_policy import require, matches, REPO
from .receipt_policy import strict_json
import hashlib
import io
import zipfile

SOURCE = "6e592d983cf6729aecef6decaecb206b5a95d557"
TREE = "57a9f91eb6f25323df3ce18f191d1891f119baf8"
PRODUCTION = "f240a643db722a8280440b31d220a64bbf06c3d35c5aa0d03270e5ca6ae9893f"
BRANCH = "release/ios-combined-lightning-public-protected-20261225"
GATES = {
    51817738713: ("ci.yml", "pull_request", 1, {"lint":160197273580,"unit":160197273925}),
    51817738717: ("e2e-android.yml", "pull_request", 1, {"build":160197274069,"test":160203454451}),
    51817738808: ("e2e-ios.yml", "pull_request", 1, {"build":160197273777,"test":160226089520}),
    51817738893: ("xbt-lnd-ios.yml", "pull_request", 3, {"tor-fee-unit":160243691774,"regtest (payments)":160243693277,"regtest (wallet)":160243694682,"public-sync":160243694934,"release-policy":160243738665,"tor-smoke":160243753527}),
    51817954786: ("standard-hardware-ios.yml", "workflow_dispatch", 1, {"build":160197970906,"Watch-only signing on iOS simulator":160224858235}),
    51818019361: ("native-bip84-rbf-ios.yml", "workflow_dispatch", 5, {"build":160288711869,"Native ios (rbf)":160288663850}),
}
ARTIFACTS = {
    17864063975: (51817954786, "build", "4607626159538f09c58c5e3dfbef50df99374bcb717babf4df439dfab0f84a7d"),
    17865144413: (51817954786, "Watch-only signing on iOS simulator", "03d3591dfaeff81db8db93d062491b21be5708ff8c7f63d7115a65c0559eaa1f"),
    17873665190: (51818019361, "Native ios (rbf)", "3a24597e048743c0b9dd4e707b80677f6bf1419f86650845adae46fc3979e1a7"),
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
