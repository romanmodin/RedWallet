"""Independent qualification pins for the reviewed TestFlight upload.

Advance only with matching signed and uploaded receipts in the publisher review.
The dispatch also requires an exact match with the active signing policy.
"""
SOURCE = "6e592d983cf6729aecef6decaecb206b5a95d557"
PRODUCTION = "f240a643db722a8280440b31d220a64bbf06c3d35c5aa0d03270e5ca6ae9893f"
EVIDENCE_SHA256 = "365d1aca9f8948649e94132d9fb5aa6098c98f976c0564c756a3884111ee7046"
RUN_VARIABLES = {
    "CI_RUN_ID":51817738713, "ANDROID_RUN_ID":51817738717, "IOS_RUN_ID":51817738808,
    "LND_IOS_RUN_ID":51817738893, "HARDWARE_IOS_RUN_ID":51817954786, "FUNDED_IOS_RUN_ID":51818019361,
}
