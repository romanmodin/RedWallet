"""Offline publisher regressions. No credential, real package or Apple access."""
from copy import deepcopy
import hashlib
from io import BytesIO
from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock, patch
import os
import sys
from zipfile import ZipFile

from .gate_bundle_policy import REPO
from .public_qualification import REPOSITORY_ID
from .public_release_runs import BUILD, UPLOAD, STEPS, FLOW, RECEIPTS, check_pair, load_receipt
from .publisher_context import approved_paths, verify_publisher

verifier = runpy.run_path(str(Path(__file__).resolve().parents[1] / "verify-uploaded-public-beta.py"))


def stage(kind, rid):
    repo = dict(id=REPOSITORY_ID, full_name=REPO)
    run = dict(id=rid, repository=repo, head_repository=repo, head_sha="a"*40, head_branch="main",
               path=FLOW, event="workflow_dispatch", status="completed", conclusion="success", run_attempt=1,
               created_at="2026-01-01T01:00:00Z" if kind == BUILD else "2026-01-01T04:00:00Z",
               updated_at="2026-01-01T03:00:00Z" if kind == BUILD else "2026-01-01T06:00:00Z")
    jobs = [dict(name=name, id=10*rid+i, run_id=rid, head_sha=run["head_sha"], run_attempt=1,
                 status="completed", conclusion="success" if name == kind else "skipped",
                 started_at=run["created_at"], completed_at=run["updated_at"],
                 steps=[dict(name=s, number=j, status="completed", conclusion="success")
                        for j, s in enumerate(STEPS[name], 1)] if name == kind else [])
            for i, name in enumerate((BUILD, UPLOAD))]
    archive = dict(id=100*rid, name=RECEIPTS[kind], expired=False, size_in_bytes=100,
                   digest="sha256:" + ("b" if kind == BUILD else "c")*64, created_at=run["created_at"],
                   workflow_run=dict(id=rid, repository_id=repo["id"], head_repository_id=repo["id"],
                                     head_sha=run["head_sha"], head_branch="main"))
    return run, dict(total_count=2, jobs=jobs), dict(total_count=1, artifacts=[archive])


class PublisherTests(unittest.TestCase):
    def test_upload_must_reuse_a_separate_successful_signing_run(self):
        signing, upload = stage(BUILD, 10), stage(UPLOAD, 20)
        pins = dict(orchestration="a"*40, signing_id="10", signing_attempt=1, upload_id="20", upload_attempt=1)
        self.assertEqual([a["id"] for a in check_pair(signing, upload, **pins)], [1000, 2000])
        for path, value in [
            ((0, "run_attempt"), 2), ((0, "head_branch"), "other"), ((0, "head_sha"), "b"*40),
            ((0, "created_at"), "2025-01-01T01:00:00Z"), ((1, "jobs", 0, "conclusion"), "success"),
            ((1, "jobs", 1, "steps", -2, "conclusion"), "skipped"), ((1, "total_count"), 3),
            ((2, "artifacts", 0, "expired"), True), ((2, "artifacts", 0, "workflow_run", "id"), 10),
            ((2, "artifacts", 0, "created_at"), "2026-01-01T02:00:00Z"),
        ]:
            other = deepcopy(upload)
            obj = other
            for key in path[:-1]:
                obj = obj[key]
            obj[path[-1]] = value
            with self.subTest(path=path), self.assertRaises(ValueError):
                check_pair(signing, other, **pins)

    def test_receipt_bytes_are_bound_to_the_archive(self):
        stream = BytesIO()
        with ZipFile(stream, "w") as archive:
            archive.writestr("ios-ipa-verification.json", b"{}")
        raw = stream.getvalue()
        meta = dict(size_in_bytes=len(raw), digest="sha256:" + hashlib.sha256(raw).hexdigest())
        self.assertEqual(load_receipt(meta, raw, expected_bytes=b"{}"), {})
        with self.assertRaises(ValueError):
            load_receipt(meta, raw, expected_bytes=b"{} ")
        with self.assertRaises(ValueError):
            load_receipt(meta, raw[:-1]+b"x")

    def test_pins_and_dispatch_boundary(self):
        pins = verifier["APPROVED"]
        validate = verifier["validate_release"]
        validate(pins)
        self.assertFalse(any("apple.com" in path for path in approved_paths(pins)))
        for bad in (dict(upload_id=pins["signing_id"]), dict(upload_attempt=True),
                    dict(reviewed_archives=pins["reviewed_archives"][:1]*2),
                    dict(gate_runs={}), dict(paths=True)):
            with self.subTest(change=bad), self.assertRaises(ValueError):
                validate(dict(pins, **bad))
        env = dict(GITHUB_WORKSPACE="/tmp", GITHUB_SHA="a"*40, GITHUB_REPOSITORY=REPO,
                   GITHUB_JOB="publish", GITHUB_REF="refs/heads/main", GITHUB_EVENT_NAME="pull_request")
        with self.assertRaisesRegex(ValueError, "context"):
            verify_publisher(env, pins, lambda _: self.fail("Unexpected network access"))

    def test_previous_upload_cannot_follow_new_signing_pins(self):
        main = verifier["main"]
        pins = verifier["APPROVED"]
        record = Mock()
        with patch.dict(os.environ, UPLOAD_RUN_ID=pins["upload_id"]), \
                patch.object(sys, "argv", ["verify-uploaded-public-beta.py"]), \
                patch.object(verifier["gate_bundle_policy"], "SOURCE", pins["source"]), \
                patch.object(verifier["gate_bundle_policy"], "PRODUCTION", pins["production"]), \
                patch.object(verifier["public_qualification"], "RUN_VARIABLES", pins["gate_runs"]), \
                patch.dict(main.__globals__, ACTIVE_EVIDENCE_SHA256=verifier["EVIDENCE_SHA256"],
                           record_verified_digest=record):
            main()
            record.assert_called_once_with(os.environ, pins)
            record.reset_mock()
            for obj, field, value in [
                (verifier["gate_bundle_policy"], "SOURCE", "a"*40),
                (verifier["gate_bundle_policy"], "PRODUCTION", "a"*64),
                (verifier["public_qualification"], "RUN_VARIABLES", {}),
            ]:
                with patch.object(obj, field, value), self.assertRaisesRegex(ValueError, "separately reviewed"):
                    main()
            with patch.dict(main.__globals__, ACTIVE_EVIDENCE_SHA256="a"*64), \
                    self.assertRaisesRegex(ValueError, "separately reviewed"):
                main()
            record.assert_not_called()
