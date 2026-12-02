"""The two standalone apps admitted by the internal TestFlight workflow."""
import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Target:
    app_id: str
    bundle: str
    name: str
    version: str
    build: str
    executable: str
    archive: str
    group: str
    group_name: str


KILOBOT = Target("6838899911", "dev.kilowallet.tests.KilobotWallet", "Kilobot QA", "1.0.0", "5",
                 "Kilowallet", "KilobotQA", "dfd773b1-2601-45e6-a854-45ecf6f26f91", "Kilobot QA Internal")
KILOJOIN = Target("6841819394", "com.romanmodin.kilojoin-foreground-qa", "KiloJoin QA", "1.0", "1",
                  "BlueWallet", "KiloJoinQA", "829d176d-aa13-49a5-b13b-d7b39167f4f2", "Roman Only")

TARGET = {"kilobot": KILOBOT, "kilojoin": KILOJOIN}[os.environ.get("QA_TARGET", "kilobot")]
