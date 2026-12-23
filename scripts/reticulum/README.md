# RedWallet Wi-Fi Reticulum gateway

The iOS XBT broadcast tool accepts a finalized Unified (0x21) transaction. Choose **Use Reticulum gateway**, enter the gateway HTTPS origin and access code, and tap **Send via Reticulum**. The phone sends the exact signed bytes to the LAN gateway. The gateway identifies itself to a pinned Reticulum receiver, which submits those bytes to a local XBT Knots node. The app matches the returned network, transaction ID, and SHA-256 digest of the full serialization, including the witness. The receipt is the gateway's report of node acceptance. Confirmation takes place separately on chain.

Debug JavaScript builds select regtest. Release JavaScript builds select XBT mainnet. On mainnet the receiver checks the XBT fork checkpoint before submission. The phone accepts a local HTTPS name ending in .local or a private IPv4 address, with a matching certificate trusted by iOS. Start the handoff with the app open. After a connection loss, check the transaction ID before trying again.

## Run the isolated test

On a computer with Python 3, RNS 1.6.2, embit 0.8.0, OpenSSL, and the XBT Knots executables, run:

```sh
XBT_KNOTS_BIN_DIR=/path/to/xbt-knots/bin python3 scripts/reticulum/check-signed-relay.py
```

The test creates temporary TLS credentials, Reticulum identities, two loopback Reticulum interfaces, and a wallet-disabled regtest node. It submits a synthetic Unified transaction over HTTPS, checks the node's returned transaction bytes, and mines a confirmation. It also tests an incorrect gateway code and an invalid signature.

## Run with an existing Reticulum network

The gateway and receiver each use their own Reticulum config directory and identity. Configure a reachable Reticulum interface on each. Generate each identity on the computer that uses it with `rnid -g identity`. Give the receiver the gateway identity hash (`rnid -i identity -p`). Give the gateway the receiver's public key in hex (`rnid -i identity -x -F`).

On the receiver computer, point the CLI at the local node's data directory:

```sh
python3 gateway.py --config ./receiver-config --identity ./receiver.id --network regtest receiver \
  --allowed-sender GATEWAY_IDENTITY_HASH --cli /path/to/xbt-knots/bin/bitcoin-cli --datadir /path/to/regtest-node
```

On the gateway computer, provision a certificate and key for the LAN address. Generate the shared access code once with `(umask 077 && openssl rand -hex 24 > gateway.code)`. Give that code and the HTTPS origin to the phone user.

```sh
python3 gateway.py --config ./gateway-config --identity ./gateway.id --network regtest gateway \
  --receiver-public RECEIVER_PUBLIC_KEY_HEX --code-file ./gateway.code \
  --listen LAN_IPV4_ADDRESS --port 8443 --cert ./gateway-cert.pem --key ./gateway-key.pem
```

The sender identity and receiver public key stay fixed across requests. This implementation permits one in-flight submission per gateway. It makes one Reticulum request per explicit send. There is no offline queue or automatic rebroadcast.

## Bluetooth handoff on iPhone

A Linux gateway with BlueZ and a BLE adapter can advertise a one-time RedWallet invitation.
The iPhone must be within Bluetooth range of the gateway. The gateway still needs a Reticulum
path to the configured receiver. This GATT service is specific to RedWallet. Start the transfer
with RedWallet in the foreground.

Install `bluez-peripheral==0.2.0a5` in the gateway's Python environment. With the same
receiver and identities described above, run the following on the Linux gateway:

```sh
python3 bluetooth_gateway.py --config ./gateway-config --identity ./gateway.id \
  --network regtest --receiver-public RECEIVER_PUBLIC_KEY_HEX
```

The gateway displays a private invitation on its terminal. In the XBT broadcast tool,
choose **Use Reticulum gateway**, then **Use Bluetooth gateway** and enter the invitation.
Alternatively use `--invite-file` with a new file in a private directory and render it locally
with `qrencode -t ANSIUTF8 < invitation-file` to use **Scan gateway invitation**.
The gateway advertises for five minutes. The first authenticated request consumes the invitation
even if the node's result is unknown. Check the transaction ID before attempting another send.

The invitation contains a random 256-bit key. Its hash identifies the advertised service.
AES-GCM authenticates the signed transaction and network. The receipt also authenticates the
request nonce. RedWallet verifies the network, transaction ID and full transaction digest before
showing acceptance. The BLE characteristic UUIDs and fragment format are defined in
`bluetooth_gateway.py` and `ReticulumBluetooth.m`.

On a Linux test machine with BlueZ, the existing regtest command accepts `--bluetooth-gatt`.
This registers the service and advertisement on the adapter and calls the fragment handler locally.
It verifies node acceptance, exact bytes and one synthetic confirmation. Over-the-air transport,
pairing prompts, range and phone-lock behavior require a physical iPhone.

## Physical iPhone trial

Use a development build, or a dedicated QA build with the boolean
`RedWalletBluetoothRegtest` set to true in the app's bundled Info.plist before signing.
In the Bluetooth form, confirm that **Bluetooth test network · regtest** is visible.
Ordinary Release builds omit this flag. It affects only the Bluetooth transport.

On the Linux laptop, install `qrcode==8.2` in the same Python environment and start
`check-signed-relay.py --physical-iphone` with the same Knots binary directory as above.
The trial opens a local page containing two QR codes. Choose the Bluetooth gateway, scan
the synthetic transaction and the invitation into their respective fields, then send.
Enter the displayed transaction ID suffix from the iPhone into the laptop terminal.
The runner checks that the isolated node received the original bytes and mines one test block.
Its final report distinguishes the operator's screen check from the node's confirmation.
