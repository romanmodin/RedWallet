"""Run the physical iPhone check on the laptop beside the phone (isolated regtest)."""
import json
import select
import subprocess
import sys
import time
from pathlib import Path

import qrcode
import qrcode.image.svg


def qr_svg(value):
    qr = qrcode.QRCode(box_size=7, border=4)
    qr.add_data(value)
    qr.make(fit=True)
    return qr.make_image(image_factory=qrcode.image.svg.SvgPathImage).to_string(encoding="unicode")


def show_codes(work, raw, invite):
    page = work / "iphone.html"
    page.write_text(
        '<!doctype html><meta charset=utf-8><meta name="referrer" content="no-referrer">'
        '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;">'
        '<title>RedWallet Bluetooth test</title><style>body{font:18px system-ui;margin:2rem;max-width:45rem}'
        'svg{width:min(90vw,32rem);height:auto;background:white}details{margin:1.5rem 0}</style>'
        '<h1>RedWallet Bluetooth test</h1><p>Use a regtest-enabled iPhone build. Keep it open during the transfer.</p>'
        '<details open><summary>1. Scan the signed test transaction</summary>'
        '<p>In Broadcast on XBT, use the transaction scanner.</p>' + qr_svg(raw.hex()) + '</details>'
        '<details><summary>2. Scan the one-time gateway invitation</summary>'
        '<p>Choose Use Reticulum gateway, Use Bluetooth gateway, then Scan gateway invitation. '
        'Tap Send via Reticulum.</p>' + qr_svg(invite) + '</details>'
        '<p>When RedWallet displays acceptance, return to the laptop terminal to compare the receipt.</p>'
    )
    page.chmod(0o600)
    subprocess.run(["xdg-open", page.as_uri()], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def run(work, stack, spawn, raw, txid, receiver_public, rpc, address):
    import hashlib
    invite_file = work / "bluetooth.invite"
    script = Path(__file__).with_name("bluetooth_gateway.py")
    proc = spawn(stack, [sys.executable, str(script), "--config", str(work / "gateway"),
                         "--identity", str(work / "gateway.id"), "--network", "regtest",
                         "--receiver-public", receiver_public, "--invite-file", str(invite_file)])
    deadline = time.monotonic() + 25
    while not invite_file.exists() or invite_file.stat().st_size < 72:
        if proc.poll() is not None or time.monotonic() > deadline:
            raise RuntimeError("Bluetooth gateway did not advertise an invitation")
        time.sleep(0.15)
    show_codes(work, raw, invite_file.read_text().strip())
    print("Scan both codes on the laptop. After the phone shows acceptance, type the last 8 characters "
          "of the transaction ID displayed on the PHONE, then press Enter.", flush=True)
    if not select.select([sys.stdin], [], [], 295)[0]:
        raise RuntimeError("Expired without a phone receipt")
    observed = sys.stdin.readline().strip().lower()
    if observed != txid[-8:]:
        raise RuntimeError("Phone receipt was not confirmed")
    if txid not in json.loads(rpc("getrawmempool")) or rpc("getrawtransaction", txid) != raw.hex():
        raise RuntimeError("Isolated node did not receive the exact signed bytes")
    block = json.loads(rpc("generatetoaddress", 1, address))[0]
    if txid not in json.loads(rpc("getblock", block))["tx"]:
        raise RuntimeError("Transaction absent from the test block")
    print(json.dumps({"network": "regtest", "txid": txid, "sha256": hashlib.sha256(raw).hexdigest(),
                      "confirmation": 1, "phone_receipt": "suffix entered by operator"}), flush=True)

