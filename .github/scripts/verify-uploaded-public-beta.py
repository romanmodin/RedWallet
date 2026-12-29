#!/usr/bin/env python3
"""Verify both reviewed public dispatches and all six app gates before Apple access."""
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from public_parity import gate_bundle_policy, public_qualification
from public_parity.public_handoff_policy import PATHS, EVIDENCE_SHA256 as ACTIVE_EVIDENCE_SHA256
from public_parity.publisher_qualification import SOURCE, PRODUCTION, RUN_VARIABLES, EVIDENCE_SHA256
from public_parity.publisher_context import approved_paths
from public_parity.publisher_transport import record_verified_digest
from public_parity.receipt_policy import require, strict_equal, strict_json

# Release changes require a new reviewed commit. Never source these values from workflow input.
APPROVED = {'source': '6e592d983cf6729aecef6decaecb206b5a95d557',
 'production': 'f240a643db722a8280440b31d220a64bbf06c3d35c5aa0d03270e5ca6ae9893f',
 'paths': 1189,
 'gate_runs': {'CI_RUN_ID': 51817738713,
               'ANDROID_RUN_ID': 51817738717,
               'IOS_RUN_ID': 51817738808,
               'LND_IOS_RUN_ID': 51817738893,
               'HARDWARE_IOS_RUN_ID': 51817954786,
               'FUNDED_IOS_RUN_ID': 51818019361},
 'orchestration': '13d94ffe50a4c5152540a4bbf268cf13e24d2775',
 'expected_build': '1798351731',
 'reviewed_ipa': '380d5872e75c5d393c8c7e1b36349f1c81818fcf537ae027827b09a28c622b46',
 'signing_id': '52065715954',
 'upload_id': '52071871460',
 'signing_attempt': 1,
 'upload_attempt': 1,
 'reviewed_archives': [[17959842151,
                        'sha256:9994b39675819f57d156234ce7a15e1803cf7b24a27f6e62681f709ecb7c5bb9'],
                       [17960598519,
                        'sha256:ee2b13139c74af60075718551732dbf90c09b3f1611fab3e8d77122c5bc44907']],
 'apple_build_id': '80e35505-d7a1-4db4-b079-3529c847cb2b'}


def validate_release(pins):
    require(type(pins) is dict and set(pins) == {
        "source", "production", "paths", "gate_runs", "orchestration", "reviewed_ipa",
        "expected_build", "signing_id", "signing_attempt", "upload_id", "upload_attempt",
        "reviewed_archives", "apple_build_id",
    }, "Missing or unexpected public release pins")
    require(pins["source"] == SOURCE and pins["production"] == PRODUCTION
            and strict_equal(pins["paths"], PATHS) and strict_equal(pins["gate_runs"], RUN_VARIABLES),
            "Release differs from approved production source or qualification")
    require(re.fullmatch("[a-f0-9]{40}", pins["orchestration"])
            and re.fullmatch("[a-f0-9]{64}", pins["reviewed_ipa"])
            and re.fullmatch("[1-9][0-9]*", pins["expected_build"]),
            "Invalid workflow revision, IPA digest or build")
    require(re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", pins["apple_build_id"]),
            "Invalid Apple build identity")
    approved_paths(pins)
    ids = {pins["signing_id"], pins["upload_id"]}
    require(len(ids) == 2 and not ids.intersection(map(str, RUN_VARIABLES.values())),
            "Expected two distinct release runs separate from qualification")
    require(len({value for _, value in pins["reviewed_archives"]}) == 2,
            "Expected distinct signing and upload receipt archives")


def require_current_qualification():
    # A new signing candidate must never inherit the preceding build's release authorization.
    require(SOURCE == gate_bundle_policy.SOURCE and PRODUCTION == gate_bundle_policy.PRODUCTION
            and strict_equal(RUN_VARIABLES, public_qualification.RUN_VARIABLES)
            and EVIDENCE_SHA256 == ACTIVE_EVIDENCE_SHA256,
            "Publisher requires a separately reviewed upload matching the active qualification")


def main():
    validate_release(APPROVED)
    require(os.environ.get("UPLOAD_RUN_ID") == APPROVED["upload_id"], "Workflow upload pin mismatch")
    if sys.argv[1:] == ["--check-pins"]:
        data = sys.stdin.buffer.read(4097)
        require(0 < len(data) <= 4096, "Missing or oversized publisher configuration")
        expected = {
            "app": "6817118871", "bundle": "com.romanmodin.redwallet", "version": "8.0.1",
            "group": "463ff340-3283-4f17-949d-39c7aa929da2", "groupName": "RedWallet Early Testers",
            "publicLink": "https://testflight.apple.com/join/UuExh5RP",
            "build": APPROVED["expected_build"], "appleBuild": APPROVED["apple_build_id"],
            "source": SOURCE, "ipa": APPROVED["reviewed_ipa"], "uploadRun": APPROVED["upload_id"],
            "orchestration": APPROVED["orchestration"],
        }
        require(strict_equal(strict_json(data), expected), "Publisher identity or audience mismatch")
        return
    require(len(sys.argv) == 1, "Unexpected publisher arguments")
    require_current_qualification()
    record_verified_digest(os.environ, APPROVED)


if __name__ == "__main__":
    main()
