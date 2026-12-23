"""Exercise the gateway on a real BlueZ adapter using local calls in place of a phone."""
import asyncio
import json
import secrets
from types import SimpleNamespace

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from dbus_fast.errors import DBusError
from bluez_peripheral.util import get_message_bus
import RNS

import bluetooth_gateway as ble
import gateway


async def exercise(config, sender, receiver, raw):
    RNS.Reticulum(configdir=str(config))
    public = RNS.Identity(create_keys=False)
    public.load_public_key(receiver.get_public_key())
    dest = RNS.Destination(public, RNS.Destination.OUT, RNS.Destination.SINGLE, gateway.APP, gateway.ASPECT)
    key = secrets.token_bytes(32)
    service = ble.Handoff(key, "regtest", lambda data: gateway.forward(sender, dest, "regtest", data))
    bus = await get_message_bus()
    try:
        advert = await ble.advertise(bus, service)
        print("BlueZ registered GATT service and advertisement", flush=True)
        device = "/synthetic/phone"
        options = SimpleNamespace(device=device, offset=0)
        request_nonce = secrets.token_bytes(12)
        context = b"RedWallet BLE v1/regtest"
        cipher = AESGCM(key)
        packet = request_nonce + cipher.encrypt(request_nonce, raw, context)
        service.accept(b"\0", device)
        bad = bytearray(packet)
        bad[-1] ^= 1
        try:
            service.accept(b"\2" + bad, device)
        except DBusError:
            pass
        else:
            raise AssertionError("Unauthenticated data accepted")
        assert not service.consumed
        service.accept(b"\0", device)
        for i in range(0, len(packet), 19):
            end = min(i + 19, len(packet))
            flag = 2 if end == len(packet) else 1
            service.accept(bytes([flag]) + packet[i:end], device)
        try:
            service.accept(b"\0", device)
        except DBusError:
            pass
        else:
            raise AssertionError("Invitation reused")
        await asyncio.wait_for(service.worker, 82)
        response = service.read_receipt(options)
        return json.loads(cipher.decrypt(response[:12], response[12:], context + b"/receipt/" + request_nonce))
    finally:
        bus.disconnect()

