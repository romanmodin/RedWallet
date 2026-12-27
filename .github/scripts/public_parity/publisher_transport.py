"""Read-only verification before the existing, separately approved public publisher step."""
import hashlib
import subprocess
from threading import Timer

from .publisher_context import approved_paths, verify_publisher
from .receipt_policy import require


def reader(pins):
    allowed = frozenset(approved_paths(pins))

    def get(path):
        require(path in allowed, "Unexpected release evidence request")
        command = ["gh", "api", "--hostname", "github.com", "--method", "GET", path]
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              stdin=subprocess.DEVNULL) as proc:
            timer = Timer(60, proc.kill)
            timer.start()
            try:
                data = proc.stdout.read(2097153)
                require(0 < len(data) <= 2097152, "Missing or oversized release evidence")
                require(proc.wait(timeout=10) == 0, "Release evidence request failed")
                return data
            finally:
                timer.cancel()
                if proc.poll() is None:
                    proc.kill()
    return get


def verify_dispatch(env, pins):
    # Only the existing GitHub verification step runs this, before Apple access.
    # Return the original verified byte digest for the next step's read, never a rewritten receipt.
    receipt = verify_publisher(env, pins, reader(pins))
    return hashlib.sha256(receipt).hexdigest()


def record_verified_digest(env, pins):
    """Publish a step output only after all package, handoff and six-gate checks pass."""
    digest = verify_dispatch(env, pins)
    with open(env["GITHUB_OUTPUT"], "a", encoding="ascii") as output:
        print(f"verified_receipt_sha256={digest}", file=output)
