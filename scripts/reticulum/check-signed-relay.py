"""Exercise the Wi-Fi HTTPS contract and two Reticulum peers on isolated loopback regtest."""
import hashlib
import json
import os
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from contextlib import ExitStack
from pathlib import Path

import RNS
from embit import ec, script, transaction as tr
from embit.networks import NETWORKS

GATEWAY = Path(__file__).with_name("gateway.py").resolve()
BIN = Path(os.environ["XBT_KNOTS_BIN_DIR"]).resolve()


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def spawn(stack, command):
    proc = subprocess.Popen(command)
    def stop():
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
    stack.callback(stop)
    return proc


def listen_ready(proc, number):
    deadline = time.monotonic() + 20
    while proc.poll() is None and time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", number), timeout=0.3):
                return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError("Test service did not listen")


def mesh_config(work, role, number):
    directory = work / role
    directory.mkdir()
    server = role == "receiver"
    interface = "TCPServerInterface" if server else "TCPClientInterface"
    target = "listen" if server else "target"
    (directory / "config").write_text(
        f"[reticulum]\nshare_instance = No\nenable_transport = No\n[interfaces]\n[[test]]\n"
        f"type = {interface}\nenabled = Yes\n{target}_{'ip' if server else 'host'} = 127.0.0.1\n{target}_port = {number}\n"
    )


def signed_fixture(coinbase, pub, key, spk):
    output = next(o for o in coinbase["vout"] if o["scriptPubKey"]["hex"] == spk.data.hex())
    value = round(output["value"] * 100_000_000)
    prev = tr.TransactionInput(bytes.fromhex(coinbase["txid"]), output["n"])
    tx = tr.Transaction(vin=[prev], vout=[tr.TransactionOutput(value - 2000, spk)])
    # Independent one-input implementation of XBT Unified SegWit v0, checked by Knots consensus.
    digest = lambda b: hashlib.sha256(b).digest()
    little = lambda i, n: i.to_bytes(n, "little")
    tag = digest(b"UnifiedSighash")
    message = b"".join([
        bytes([0, 0x21]), little(tx.version, 4), little(tx.locktime, 5),
        digest(prev.txid[::-1] + little(prev.vout, 4)), digest(little(value, 8)),
        digest(spk.serialize()), digest(little(prev.sequence, 4)), digest(tx.vout[0].serialize()),
        bytes([1]), little(0, 4), script.p2pkh(pub).serialize(),
    ])
    prev.witness = tr.Witness([key.sign(digest(tag + tag + message)).serialize() + bytes([0x21]), pub.sec()])
    return tx


def probe(work, stack, bluetooth=False, physical_iphone=False):
    node_dir = work / "node"
    node_dir.mkdir()
    rpc_port, mesh_port, web_port = port(), port(), port()
    if len({rpc_port, mesh_port, web_port}) != 3:
        raise RuntimeError("Test ports collided")
    (node_dir / "bitcoin.conf").write_text(f"[regtest]\nrpcport={rpc_port}\n")
    spawn(stack, [str(BIN / "bitcoind"), "-regtest", f"-datadir={node_dir}", "-server", "-disablewallet",
                  "-listen=0", "-connect=0", "-dnsseed=0", "-discover=0", "-rpcbind=127.0.0.1",
                  "-rpcallowip=127.0.0.1", "-testactivationheight=blake2b@150",
                  "-blake2b_headline=RedWallet-public-regtest-only", "-printtoconsole=0"])
    def rpc(method, *params):
        return subprocess.check_output([str(BIN / "bitcoin-cli"), "-regtest", "-rpcwait", "-rpcwaittimeout=15",
                                        f"-datadir={node_dir}", method, *map(str, params)], text=True, timeout=30).strip()
    assert json.loads(rpc("getblockchaininfo"))["chain"] == "regtest"
    key = ec.PrivateKey(os.urandom(32))
    pub = key.get_public_key()
    spk = script.p2wpkh(pub)
    address = spk.address(NETWORKS["regtest"])
    blocks = json.loads(rpc("generatetoaddress", 150, address))
    assert len(rpc("getblockheader", blocks[-1], "false")) == 328
    tx = signed_fixture(json.loads(rpc("getblock", blocks[0], 2))["tx"][0], pub, key, spk)
    raw = tx.serialize()

    identities = {}
    for role in ("receiver", "gateway"):
        mesh_config(work, role, mesh_port)
        identities[role] = RNS.Identity()
        identities[role].to_file(str(work / (role + ".id")))
    code = secrets.token_urlsafe(24)
    (work / "code").write_text(code)
    cert, tls_key = work / "cert.pem", work / "key.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
                    "-out", str(cert), "-keyout", str(tls_key)], check=True, capture_output=True)
    def service(role, args):
        return spawn(stack, [sys.executable, str(GATEWAY), "--config", str(work / role), "--identity",
                             str(work / (role + ".id")), "--network", "regtest", role, *args])
    rx = service("receiver", ["--allowed-sender", identities["gateway"].hash.hex(),
                              "--cli", str(BIN / "bitcoin-cli"), "--datadir", str(node_dir)])
    listen_ready(rx, mesh_port)
    if physical_iphone:
        import check_physical_iphone
        check_physical_iphone.run(work, stack, spawn, raw, tx.txid().hex(),
                                  identities["receiver"].get_public_key().hex(), rpc, address)
        return
    gw = service("gateway", ["--receiver-public", identities["receiver"].get_public_key().hex(),
                             "--code-file", str(work / "code"), "--cert", str(cert), "--key", str(tls_key), "--port", str(web_port)])
    ctx = ssl.create_default_context(cafile=str(cert))
    url = f"https://127.0.0.1:{web_port}/v1/xbt/regtest/transactions"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=ctx))
    def post(body, bearer, endpoint=url):
        req = urllib.request.Request(endpoint, data=body, headers={"Authorization": "Bearer " + bearer, "Content-Type": "text/plain"})
        with opener.open(req, timeout=85) as response:
            return json.load(response)
    deadline = time.monotonic() + 20
    while True:
        try:
            post(b"00", "wrong-code")
        except urllib.error.HTTPError as exc:
            assert exc.code == 403
            break
        except urllib.error.URLError:
            if gw.poll() is not None or time.monotonic() > deadline:
                raise
            time.sleep(0.2)
        else:
            raise AssertionError("Unauthenticated request accepted")
    try:
        post(b"", code, url.replace("/regtest/", "/main/"))
    except urllib.error.HTTPError as exc:
        assert exc.code == 404
    else:
        raise AssertionError("Wrong network endpoint accepted")
    invalid = tx.vin[0].witness.items[0]
    tx.vin[0].witness.items[0] = invalid[:-1] + bytes([1])
    assert post(tx.serialize().hex().encode(), code)["status"] == "rejected"
    assert json.loads(rpc("getrawmempool")) == []
    if bluetooth:
        import asyncio
        from check_bluetooth_gatt import exercise
        mesh_config(work, "bluetooth", mesh_port)
        receipt = asyncio.run(exercise(work / "bluetooth", identities["gateway"], identities["receiver"], raw))
    else:
        receipt = post(raw.hex().encode(), code)
    assert receipt == {"status": "accepted", "network": "regtest", "txid": tx.txid().hex(), "sha256": hashlib.sha256(raw).hexdigest()}, receipt
    assert rpc("getrawtransaction", receipt["txid"]) == raw.hex()
    block = json.loads(rpc("generatetoaddress", 1, address))[0]
    assert receipt["txid"] in json.loads(rpc("getblock", block))["tx"]
    print(json.dumps({"transport": ("local GATT handler + Reticulum TCP loopback" if bluetooth else "HTTPS + Reticulum TCP loopback"), "network": "XBT regtest", "receipt": receipt,
                      "confirmation": 1, "unauthorized_http": 403, "wrong_network_http": 404, "invalid_signature": "rejected"}), flush=True)


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--bluetooth-gatt", action="store_true")
    mode.add_argument("--physical-iphone", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="rw-reticulum-") as temp, ExitStack() as services:
        probe(Path(temp), services, args.bluetooth_gatt, args.physical_iphone)
