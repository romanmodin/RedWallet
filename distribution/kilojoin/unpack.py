"""Extract only regular files and directories from the same-run unsigned iPhone archive."""
import os
import shutil
import stat
import sys
import zipfile
from pathlib import Path, PurePosixPath


def unpack(path, root):
    with zipfile.ZipFile(path) as archive:
        for entry in archive.infolist():
            name = PurePosixPath(entry.filename)
            mode = entry.external_attr >> 16
            if (not name.parts or name.parts[0] != "KiloJoinQA.xcarchive"
                    or ".." in name.parts or "\\" in entry.filename
                    or stat.S_IFMT(mode) not in (stat.S_IFREG, stat.S_IFDIR)
                    or entry.is_dir() != stat.S_ISDIR(mode)):
                raise ValueError("Unexpected archive member " + entry.filename)
            dest = root.joinpath(*name.parts)
            if entry.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(entry) as source, dest.open("xb") as target:
                    shutil.copyfileobj(source, target)
                dest.chmod(0o755 if mode & 0o111 else 0o644)


if __name__ == "__main__":
    unpack(sys.argv[1], Path(os.environ["RUNNER_TEMP"]))
