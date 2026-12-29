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
APPROVED = {'expected_build': '1798539506',
 'gate_runs': {'ANDROID_RUN_ID': 52218254675,
               'CI_RUN_ID': 52218254588,
               'FUNDED_IOS_RUN_ID': 52218353507,
               'HARDWARE_IOS_RUN_ID': 52218334633,
               'IOS_RUN_ID': 52218254615,
               'LND_IOS_RUN_ID': 52218254598},
 'orchestration': 'a7d5c3f7aed1f31bcbdf020229600ecac1772d11',
 'paths': 1189,
 'production': '4cda176eb984885c959ca685da2ce0e832212020553a7066dced401711a41e56',
 'reviewed_archives': [[18135349727,
                        'sha256:7a6169856a3e47116af530a1b69226b471b66f59f9b7bb82f702da06ecc38bb2'],
                       [18139451154,
                        'sha256:97c897ee54971e2c2c1821a8443448586dd3225dc65d0ec7a61d11dbfcb73fc5']],
 'reviewed_ipa': '7356185af54aeb8581967e0d359d9ee3bf1887e1a4e7d7cdf21d40b3cc558fd9',
 'signing_attempt': 1,
 'signing_id': '52487713578',
 'source': 'f6a7acd3c02ccb9ccc34766e15563c748d649670',
 'upload_attempt': 1,
 'upload_id': '52508012891',
 'apple_build_id': '512c9b4d-7fc2-4243-9bb3-33f51d73e555'}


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
            "internalGroup": "0bc2722a-48b6-4520-871d-dd5a4a8988cb", "internalGroupName": "Roman iPhone Testing",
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
