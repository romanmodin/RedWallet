import { rewardParentMedianTime, xbtV2BlockHash } from './block-header-hash';
import { XBT_MAINNET_CHECKPOINT_HEIGHT } from './electrum-checkpoint';
import { Transaction, crypto, script } from 'bitcoinjs-lib';

// Bitcoin Core v29.0, src/validation.cpp (BIP34_IMPLIES_BIP30_LIMIT).
// Earliest reported pre-BIP34 coinbase height prefix in the post-fork range.
export const SHA256_REWARD_HEIGHT_EXCLUSIVE_LIMIT = 1_983_702;

/** Supplied by a trusted current BTC chain view separate from the proof source.
 * Production cross-checks two HTTPS explorers; this is not local chain validation.
 */
export type BtcChainAnchor = { height: number; blockHash: string; tipHeight: number; txCount: number };
export type ConflictProof = { rawTransaction: string; header: string; position: number; merkle: string[] };
const HASH = /^[0-9a-f]{64}$/i;
const fail = (): never => {
  throw new Error('Coin separation proof is invalid or insufficiently confirmed');
};

export function verifyTransactionMerklePath(included: Transaction, count: number, position: number, merkle: readonly string[], root: Uint8Array): void {
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 1000000 ||
    !Number.isSafeInteger(position) ||
    position < 0 ||
    position >= count ||
    !Array.isArray(merkle) ||
    merkle.length !== Math.ceil(Math.log2(count)) ||
    merkle.some(hash => !HASH.test(hash))
  ) fail();
  if (included.byteLength(false) === 64) fail();
  let hash = Buffer.from(included.getHash());
  let width = count;
  for (const sibling of merkle) {
    const other = Buffer.from(sibling, 'hex').reverse();
    // Bitcoin duplicates the last node only at odd-width levels. Count is
    // supplied by the authenticated block evidence.
    const duplicatedLast = width % 2 === 1 && position === width - 1;
    if (hash.equals(other) !== duplicatedLast) fail();
    hash = Buffer.from(crypto.hash256(position % 2 ? Buffer.concat([other, hash]) : Buffer.concat([hash, other])));
    position = Math.floor(position / 2);
    width = Math.ceil(width / 2);
  }
  if (position !== 0 || !hash.equals(Buffer.from(root))) fail();
}

function verifyInclusion(proof: ConflictProof, anchor: BtcChainAnchor): Transaction {
  if (
    !Number.isSafeInteger(anchor.height) ||
    anchor.height < XBT_MAINNET_CHECKPOINT_HEIGHT ||
    !Number.isSafeInteger(anchor.tipHeight) ||
    anchor.tipHeight - anchor.height + 1 < 6 ||
    !HASH.test(anchor.blockHash) ||
    !/^[0-9a-f]{160}$/i.test(proof.header) ||
    proof.rawTransaction.length > 2_000_000 ||
    !/^(?:[0-9a-f]{2})+$/i.test(proof.rawTransaction)
  )
    fail();
  const header = Buffer.from(proof.header, 'hex');
  const headerHash = Buffer.from(crypto.hash256(header)).reverse().toString('hex');
  if (headerHash !== anchor.blockHash.toLowerCase()) fail();
  const included = Transaction.fromHex(proof.rawTransaction);
  verifyTransactionMerklePath(included, anchor.txCount, proof.position, proof.merkle, header.subarray(36, 68));
  return included;
}

/** A different confirmed BTC transaction spending any funding input makes that
 * funding body impossible on the anchored BTC chain. Signature-only changes do
 * not count: they may preserve the txid. Recheck the anchor before broadcasting.
 */
export function verifyFundingConflict(funding: Transaction, proof: ConflictProof, anchor: BtcChainAnchor): string {
  if (proof.position < 1) fail();
  const conflict = verifyInclusion(proof, anchor);
  if (funding.isCoinbase() || conflict.isCoinbase() || conflict.getId() === funding.getId()) fail();
  if (
    !conflict.ins.some(input =>
      funding.ins.some(other => input.index === other.index && Buffer.from(input.hash).equals(Buffer.from(other.hash))),
    )
  )
    fail();
  return conflict.getId();
}

function rewardAtHeight(tx: Transaction, height: number): boolean {
  const encoded = script.number.encode(height);
  const prefix = Buffer.concat([Buffer.from([encoded.length]), encoded]);
  return tx.isCoinbase() && tx.ins[0].index === 0xffffffff && Buffer.from(tx.ins[0].script.subarray(0, prefix.length)).equals(prefix);
}

/** Verify one selected outpoint's dependency on a coinbase excluded by the supplied
 * current SHA-256 chain anchor. This does not certify XBT inclusion or maturity.
 * Each entry is the raw creating transaction for the previous outpoint in the path.
 */
export function verifyMinedAncestry(
  selected: { txid: string; vout: number },
  path: readonly string[],
  proof: ConflictProof,
  anchor: BtcChainAnchor,
): Transaction {
  if (anchor.height >= SHA256_REWARD_HEIGHT_EXCLUSIVE_LIMIT) fail();
  if (!path.length || path.length > 64 || proof.position !== 0 || !Number.isSafeInteger(selected.vout) || selected.vout < 0) fail();
  const canonical = verifyInclusion(proof, anchor);
  if (!rewardAtHeight(canonical, anchor.height)) fail();
  let child: Transaction | undefined;
  let chars = 0;
  for (const raw of path) {
    chars += raw.length;
    if (raw.length > 2_000_000 || chars > 16_000_000 || !/^(?:[0-9a-f]{2})+$/i.test(raw)) fail();
    const tx = Transaction.fromHex(raw);
    if (child) {
      const hash = Buffer.from(tx.getHash());
      if (!child.ins.some(input => input.index < tx.outs.length && hash.equals(Buffer.from(input.hash)))) fail();
    } else if (tx.getId() !== selected.txid || !tx.outs[selected.vout]) fail();
    child = tx;
  }
  if (!child || !rewardAtHeight(child, anchor.height) || child.getId() === canonical.getId()) return fail();
  return child;
}

/** Caller must independently authenticate the reward block hash and the tip on the same
 * XBT branch. The linked parent headers provide the median time past. A copied Electrum header alone
 * cannot establish that trust. Checks maturity for admission to the next block and returns the first eligible spend height.
 */
export function verifyXbtRewardForSpend(
  reward: Transaction,
  merkle: readonly string[],
  anchor: { header: string; blockHash: string; tipHeight: number; parentHeaders: readonly string[] },
): number {
  if (!/^[a-f0-9]{328}$/i.test(anchor.header) || !Number.isSafeInteger(anchor.tipHeight) || anchor.tipHeight > 0x7fffffff) fail();
  const header = Buffer.from(anchor.header, 'hex');
  if (xbtV2BlockHash(header) !== anchor.blockHash) fail();
  const count = header.readUInt16LE(108);
  const height = header.readInt32LE(128);
  if (
    header.readInt32LE(0) >= 0 ||
    height < XBT_MAINNET_CHECKPOINT_HEIGHT ||
    !rewardAtHeight(reward, height)
  ) fail();
  verifyTransactionMerklePath(reward, count, 0, merkle, header.subarray(36, 68));
  // Knots b4c8f9f4, Consensus::CoinbaseMaturityPolicy. Rewards covered by
  // the rolling rule retain it when a later block crosses the RDTS expiry.
  const depth = anchor.tipHeight - height + 1;
  const minimum = rewardParentMedianTime(header, anchor.parentHeaders) >= 1819756800 ? 100 : height >= 979919 ? 25920 : 6480;
  if (depth < minimum) throw new Error('XBT mining reward is immature');
  return height + minimum;
}
