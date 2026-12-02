import io
import os
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

from unpack import unpack

QA_TOOLS = Path(__file__).resolve().parents[1] / "kilobot"


class DeviceArchiveTests(unittest.TestCase):
    def test_kilojoin_identity_and_access(self):
        # Use a fresh process with the same target selection as the protected jobs.
        code = """
import internal_access as access
from sign_archive import check_app
assert access.APP_ID == "6841819394"
assert access.GROUP == "829d176d-aa13-49a5-b13b-d7b39167f4f2"
info = {"CFBundleIdentifier":"com.romanmodin.kilojoin-foreground-qa", "CFBundleDisplayName":"KiloJoin QA",
        "CFBundleShortVersionString":"1.0", "CFBundleVersion":"1", "CFBundleExecutable":"BlueWallet",
        "CFBundleSupportedPlatforms":["iPhoneOS"], "DTSDKName":"iphoneos26.5"}
check_app(info)
for update in ({"CFBundleIdentifier":"com.romanmodin.redwallet"}, {"DTSDKName":"iphonesimulator26.5"},
               {"CFBundleVersion":"5"}, {"ITSAppUsesNonExemptEncryption":False}):
    try:
        check_app(dict(info, **update))
    except ValueError:
        continue
    raise AssertionError(update)
"""
        subprocess.run([sys.executable, "-B", "-c", code], cwd=QA_TOOLS,
                       env={**os.environ, "QA_TARGET": "kilojoin"}, check=True)
        subprocess.run([sys.executable, "-B", "-m", "unittest", "test_access"],
                       cwd=QA_TOOLS, env={**os.environ, "QA_TARGET": "kilojoin"}, check=True)

    def test_extract_app_binary_and_reject_links_and_parent_paths(self):
        name = "KiloJoinQA.xcarchive/Products/Applications/BlueWallet.app/BlueWallet"
        for member, mode in ((name, stat.S_IFREG | 0o755), (name, stat.S_IFLNK | 0o777),
                             ("KiloJoinQA.xcarchive/../unexpected", stat.S_IFREG | 0o644)):
            with self.subTest(member=member, mode=mode), tempfile.TemporaryDirectory() as folder:
                data = io.BytesIO()
                with zipfile.ZipFile(data, "w") as z:
                    item = zipfile.ZipInfo(member)
                    item.external_attr = mode << 16
                    z.writestr(item, b"fixture")
                data.seek(0)
                root = Path(folder)
                if member == name and stat.S_ISREG(mode):
                    unpack(data, root)
                    self.assertTrue(os.access(root / name, os.X_OK))
                    self.assertEqual((root / name).read_bytes(), b"fixture")
                else:
                    with self.assertRaises(ValueError):
                        unpack(data, root)
