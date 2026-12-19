"""HTTPS-to-Reticulum gateway and XBT node receiver. See README.md."""
import argparse
import hashlib
import hmac
import json
import re
import ssl
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import RNS

MAX_BYTES = 100_000
APP = "redwallet"
ASPECT = "xbtgateway"
CHECKPOINT = "0000000000000050c1e5f69672f459293be14f46e5a494e7a8c8541396f18eeb"


def route(network):
    return f"/v1/{network}/broadcast"


def identity_from_file(filename):
    identity = RNS.Identity.from_file(str(filename))
    if identity is None:
        raise ValueError("An existing Reticulum identity is required")
    return identity


def load_code(filename):
    code = Path(filename).read_bytes().strip()
    if not re.fullmatch(rb"[A-Za-z0-9_-]{24,128}", code):
        raise ValueError("Use a random access code of 24–128 URL-safe characters")
    return code


def receiver(args):
    identity = identity_from_file(args.identity)
    allowed = bytes.fromhex(args.allowed_sender)
    if len(allowed) != len(identity.hash):
        raise ValueError("Invalid allowed sender identity hash")
    dest = RNS.Destination(identity, RNS.Destination.IN, RNS.Destination.SINGLE, APP, ASPECT)
    def rpc(method, *params):
        return subprocess.run(
            [args.cli, "-chain=" + args.network, "-datadir=" + str(args.datadir.resolve()),
             "-rpcconnect=127.0.0.1", "-rpcclienttimeout=10", "-stdin", method],
            input="\n".join(params), capture_output=True, text=True, timeout=12, check=True,
        ).stdout.strip()
    def submit(path, data, request_id, link_id, remote_identity, requested_at):
        if not isinstance(data, bytes) or not 0 < len(data) <= MAX_BYTES:
            return {"status": "invalid"}
        try:
            if json.loads(rpc("getblockchaininfo"))["chain"] != args.network:
                return {"status": "wrong-network"}
            if args.network == "main" and rpc("getblockhash", "961640") != CHECKPOINT:
                return {"status": "wrong-network"}
            txid = rpc("sendrawtransaction", data.hex())
        except subprocess.CalledProcessError as exc:
            # Policy and validation failures are definitive. RPC and transport errors are indeterminate.
            if re.search(r"error code: -(25|26)\b", exc.stderr):
                return {"status": "rejected"}
            return {"status": "unknown"}
        except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
            return {"status": "unknown"}
        if not re.fullmatch(r"[0-9a-f]{64}", txid):
            return {"status": "unknown"}
        return {"status": "accepted", "network": args.network, "txid": txid, "sha256": hashlib.sha256(data).hexdigest()}

    dest.register_request_handler(route(args.network), submit, allow=RNS.Destination.ALLOW_LIST, allowed_list=[allowed])
    dest.announce()
    print("Receiver ready", flush=True)
    while True:
        time.sleep(60)


def forward(sender, destination, network, raw):
    if not RNS.Transport.has_path(destination.hash):
        RNS.Transport.request_path(destination.hash)
        deadline = time.monotonic() + 12
        while not RNS.Transport.has_path(destination.hash):
            if time.monotonic() >= deadline:
                raise TimeoutError("No path to receiver")
            time.sleep(0.1)
    connected = threading.Event()
    link = RNS.Link(destination, established_callback=lambda _: connected.set())
    try:
        if not connected.wait(12):
            raise TimeoutError("Receiver unavailable")
        link.identify(sender)
        done = threading.Event()
        result = []
        def received(receipt):
            result.append(receipt.response)
            done.set()
        request = link.request(route(network), data=raw, response_callback=received,
                               failed_callback=lambda _: done.set(), timeout=45)
        if not request or not done.wait(48) or not result or not isinstance(result[0], dict):
            raise TimeoutError("No receiver receipt")
        receipt = result[0]
        if receipt.get("status") == "rejected":
            return {"status": "rejected"}
        if (receipt.get("status") != "accepted" or receipt.get("network") != network or receipt.get("sha256") != hashlib.sha256(raw).hexdigest()
                or not isinstance(receipt.get("txid"), str) or not re.fullmatch(r"[0-9a-f]{64}", receipt["txid"])):
            raise ValueError("Unverified receiver receipt")
        return {"status": "accepted", "network": network, "txid": receipt["txid"], "sha256": receipt["sha256"]}
    finally:
        link.teardown()


class GatewayServer(ThreadingHTTPServer):
    def finish_request(self, request, client_address):
        request.settimeout(10)
        with self.tls.wrap_socket(request, server_side=True) as connection:
            super().finish_request(connection, client_address)


class GatewayHandler(BaseHTTPRequestHandler):

    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != self.server.route:
            return self.send_error(404)
        length = self.headers.get("Content-Length", "")
        if self.headers.get("Transfer-Encoding") or not re.fullmatch(r"[0-9]{1,6}", length):
            return self.send_error(400)
        size = int(length)
        if not 0 < size <= 2 * MAX_BYTES or size % 2:
            return self.send_error(400)
        if not self.server.slot.acquire(blocking=False):
            return self.send_error(503)
        try:
            body = self.rfile.read(size)
            token = self.headers.get("Authorization", "").encode("latin-1")
            if not hmac.compare_digest(token, b"Bearer " + self.server.code):
                return self.send_error(403)
            if len(body) != size or not re.fullmatch(rb"[0-9a-fA-F]+", body):
                return self.send_error(400)
            try:
                result = self.server.forward(bytes.fromhex(body.decode("ascii")))
            except (OSError, ValueError):
                return self.send_error(502)
            payload = json.dumps(result).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)
        finally:
            self.server.slot.release()


def bridge(args):
    sender = identity_from_file(args.identity)
    peer = RNS.Identity(create_keys=False)
    public = bytes.fromhex(args.receiver_public)
    if len(public) != 64:
        raise ValueError("Expected a 64-byte receiver public key")
    peer.load_public_key(public)
    destination = RNS.Destination(peer, RNS.Destination.OUT, RNS.Destination.SINGLE, APP, ASPECT)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(args.cert, args.key)
    with GatewayServer((args.listen, args.port), GatewayHandler) as server:
        server.route = f"/v1/xbt/{args.network}/transactions"
        server.tls = tls
        server.code = load_code(args.code_file)
        server.slot = threading.BoundedSemaphore(1)
        server.forward = lambda raw: forward(sender, destination, args.network, raw)
        print("Gateway ready", flush=True)
        server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, help="Reticulum config directory")
    parser.add_argument("--identity", required=True)
    parser.add_argument("--network", choices=["main", "regtest"], required=True)
    roles = parser.add_subparsers(dest="role", required=True)
    node = roles.add_parser("receiver")
    node.add_argument("--allowed-sender", required=True, help="Gateway Reticulum identity hash")
    node.add_argument("--cli", required=True, help="Path to XBT Knots bitcoin-cli")
    node.add_argument("--datadir", type=Path, required=True)
    lan = roles.add_parser("gateway")
    lan.add_argument("--receiver-public", required=True, help="Pinned Reticulum receiver public key (hex)")
    lan.add_argument("--code-file", required=True)
    lan.add_argument("--cert", required=True)
    lan.add_argument("--key", required=True)
    lan.add_argument("--listen", default="127.0.0.1")
    lan.add_argument("--port", type=int, default=8443)
    args = parser.parse_args()
    RNS.Reticulum(configdir=args.config)
    if args.role == "receiver":
        receiver(args)
    else:
        bridge(args)


if __name__ == "__main__":
    main()
