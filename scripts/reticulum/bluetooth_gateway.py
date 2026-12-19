"""One-time Bluetooth LE handoff to a pinned Reticulum transaction receiver."""
import argparse
import asyncio
import hashlib
import json
import os
import secrets
import time
import uuid
from pathlib import Path

from bluez_peripheral.advert import Advertisement
from bluez_peripheral.gatt.characteristic import CharacteristicFlags, characteristic
from bluez_peripheral.gatt.service import Service
from bluez_peripheral.util import get_message_bus
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from dbus_fast.errors import DBusError

import gateway
import RNS

FRAME = "b942a821-68ab-406c-a116-c61c796524ed"
RECEIPT = "b942a822-68ab-406c-a116-c61c796524ed"


class Handoff(Service):
    def __init__(self, key, network, forward):
        service_id = str(uuid.UUID(bytes=hashlib.sha256(key).digest()[:16]))
        super().__init__(service_id)
        self.service_id = service_id
        self.cipher = AESGCM(key)
        self.context = ("RedWallet BLE v1/" + network).encode()
        self.forward = forward
        self.owner = None
        self.updated = 0
        self.data = bytearray()
        self.response = b"\0"
        self.consumed = False
        self.worker = None

    @characteristic(FRAME, CharacteristicFlags.WRITE)
    def frame(self, options):
        pass

    @frame.setter
    def frame(self, value, options):
        self.accept(bytes(value), options.device, options.offset)

    def accept(self, value, device, offset=0):
        if offset or not device or not value or len(value) > 512 or self.consumed:
            raise DBusError("org.bluez.Error.NotPermitted", "Unavailable")
        now = time.monotonic()
        if value == b"\0":
            if self.owner != device and self.owner and now - self.updated < 15:
                raise DBusError("org.bluez.Error.InProgress", "Transfer active")
            self.owner, self.updated = device, now
            self.data.clear()
            return
        if (self.owner != device or now - self.updated > 15 or value[0] not in (1, 2)
                or len(value) < 2 or len(self.data) + len(value) - 1 > gateway.MAX_BYTES + 28):
            raise DBusError("org.bluez.Error.Failed", "Invalid fragment")
        self.updated = now
        self.data.extend(value[1:])
        if value[0] == 1:
            return
        packet = bytes(self.data)
        self.data.clear()
        try:
            if len(packet) <= 28:
                raise ValueError()
            raw = self.cipher.decrypt(packet[:12], packet[12:], self.context)
        except (InvalidTag, ValueError):
            self.owner = None
            raise DBusError("org.bluez.Error.NotAuthorized", "Invalid invitation")
        # Consume the invitation before any network operation, including an uncertain submission.
        self.consumed = True
        self.worker = asyncio.create_task(self.forward_once(raw, packet[:12]))

    async def forward_once(self, raw, request_nonce):
        try:
            receipt = await asyncio.to_thread(self.forward, raw)
        except Exception:
            receipt = {"status": "unknown"}
        nonce = secrets.token_bytes(12)
        sealed = self.cipher.encrypt(nonce, json.dumps(receipt).encode(), self.context + b"/receipt/" + request_nonce)
        self.response = nonce + sealed

    @characteristic(RECEIPT, CharacteristicFlags.READ)
    def receipt(self, options):
        return self.read_receipt(options)

    def read_receipt(self, options):
        if not options.device or options.device != self.owner:
            raise DBusError("org.bluez.Error.NotAuthorized", "No matching transfer")
        return self.response[options.offset:]


async def advertise(bus, service):
    await service.register(bus)
    advert = Advertisement("RW", [service.service_id], appearance=0, timeout=300)
    await advert.register(bus)
    return advert


async def serve(args):
    RNS.Reticulum(configdir=args.config)
    sender = gateway.identity_from_file(args.identity)
    peer = RNS.Identity(create_keys=False)
    public = bytes.fromhex(args.receiver_public)
    if len(public) != 64:
        raise ValueError("Invalid receiver public key")
    peer.load_public_key(public)
    dest = RNS.Destination(peer, RNS.Destination.OUT, RNS.Destination.SINGLE, gateway.APP, gateway.ASPECT)
    key = secrets.token_bytes(32)
    service = Handoff(key, args.network, lambda raw: gateway.forward(sender, dest, args.network, raw))
    bus = await get_message_bus()
    invite = "rwble1:" + key.hex()
    wrote = False
    try:
        advert = await advertise(bus, service)
        if args.invite_file:
            fd = os.open(args.invite_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            wrote = True
            with os.fdopen(fd, "w") as target:
                target.write(invite + "\n")
        else:
            with open("/dev/tty", "w") as terminal:
                print(invite, file=terminal)
        print("Bluetooth gateway ready for one send (5 minute window)", flush=True)
        await asyncio.sleep(300)
        if service.worker:
            await service.worker
            await asyncio.sleep(10)  # let the phone read the sealed receipt
    finally:
        if wrote:
            args.invite_file.unlink(missing_ok=True)
        bus.disconnect()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    parser.add_argument("--identity", required=True)
    parser.add_argument("--network", choices=["main", "regtest"], required=True)
    parser.add_argument("--receiver-public", required=True)
    parser.add_argument("--invite-file", type=Path, help="Write invitation to a new private file instead of the local terminal")
    asyncio.run(serve(parser.parse_args()))

