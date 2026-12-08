# Nonblocking XBT chain freshness

The wallets-list header performs an advisory cross-check on mounting/foreground return and hourly while active. A disagreement is retried after two minutes. No new block is required. Recent serialized headers are compared six blocks below the lower tip; up to two blocks of propagation lag is allowed.

The indicator identifies Fulcrum/Shulcrum from its server greeting, otherwise uses “Electrum”. Offline access, receiving addresses, cached history, signing rules, and the selected server are not changed. Status details identify the evidence source, heights and verification time. A home-only match is explicitly labeled “Matches your Knots”. If a reachable public reference is ahead, agreement between two stale home services does not override the warning. This cross-check is not full SPV validation and public endpoint availability is not guaranteed.

The built-in `https://mempool.guide/api/` reference receives only public heights/block hashes. An optional HTTPS metadata endpoint can be linked to the active Electrum host/port under Settings → Network → Electrum → Chain freshness checks. References are never wallet providers and cannot become silent fallbacks. Native Knots RPC URLs, credentials, wallets, addresses, transaction IDs and balances are not sent to reference endpoints.

## Optional home endpoint

`scripts/knots-chain-reference.py` is a standalone, loopback-only example for an Umbrel XBT node. For the advisory check it returns `{height, comparisonHeight, header}` for `GET ?height=<height>`. It uses fixed read-only `getblockcount`, `getblockhash`, and `getblockheader` commands in the configured Knots container. Only the fork checkpoint and last 4096 blocks are allowed; arbitrary RPC, wallet parameters and POST are rejected. Requests have concurrency and timeout limits. The handler rechecks the active block at the requested height before replying and sends `Cache-Control: no-store`.

Host it behind your existing HTTPS proxy, preserving authentication/other routes as appropriate. The endpoint intentionally contains only public chain metadata; do not expose Knots RPC or its credential files. The supplied container name/port must be reviewed for the operator's deployment. Configure the endpoint explicitly in the app; no personal home host is hardcoded into RedWallet.

## Independent tip for mined-coin ancestry (iPhone qualification)

The experimental cold-wallet Send path needs a fresh height and block hash from a separately operated, fully validating XBT node. The network settings above configure the wallet's advisory indicator. On iPhone, open the chain indicator → Node settings (or Settings → Network → XBT Electrum), then choose **Independent node for coin-origin checks**. Test and save a separately operated HTTPS endpoint. The native editor saves it only after a successful challenge. Restart the app to apply the change. Clearing the personal reference restores the build’s `RedWalletIndependentXbtTipURL` default on restart. A successful endpoint check establishes connectivity and challenge support; operator independence still needs verification. An unconfigured endpoint leaves the mined-coin proof unavailable.

The native client sends an HTTPS GET to the configured root or `/chain-reference` with only `tip=1` and a fresh 32-character lowercase hexadecimal `challenge`. The operator returns the current integer height, the 64-character lowercase hexadecimal best-block hash, and the same challenge together in one JSON object of at most 256 bytes. For example, using synthetic values:

```http
GET /chain-reference?tip=1&challenge=00112233445566778899aabbccddeeff
```

```json
{"height":980000,"hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","challenge":"00112233445566778899aabbccddeeff"}
```

The supplied handler checks the XBT checkpoint, sync status, tip timestamp and active peer connections, then rechecks the best-block hash. If the tip changes during the read, it withholds the result. A service implementing this contract should take a fresh node reading for each challenge and disable response caching. Echoing a challenge on cached chain data does not establish freshness.

To assess an operator's service, confirm who runs the validating node and indexer and whether they share a block or header upstream with the wallet's history provider. Separate public height and hash URLs can help identify a candidate. The current native reader requires the combined, challenge-bound reply. The operator receives no wallet addresses, transaction IDs or balances in this request.

## Qualification

Policy/network/lifecycle tests cover unchanged tips, either reference being available, both home services stale, two-block grace, repeated disagreement, public reference fork mismatch, offline states, late-provider results, no wallet-data reference queries, every-open/hourly scheduling, background suspension and nonmodal header interaction. Normal wallet transaction checks remain authoritative.

Native on-device header layout, TLS endpoint reachability and foreground/resume behavior must still be checked in the actual signed beta. Source/unit verification does not install an update on the user's phone.
