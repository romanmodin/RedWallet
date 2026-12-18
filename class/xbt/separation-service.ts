import { XBT_MAINNET_CHECKPOINT_HEIGHT as CHECKPOINT_HEIGHT } from './electrum-checkpoint';
import { getSeparationHTTPResponse } from './separation-http';
import { hasFreshTipTime } from './separation-freshness';
import { SEPARATION_EVIDENCE as EVIDENCE, SEPARATION_ANCHOR as ANCHOR } from './separation-http-policy';
import { Transaction, crypto } from 'bitcoinjs-lib';
import { SHA256_REWARD_HEIGHT_EXCLUSIVE_LIMIT, verifyFundingConflict, verifyMinedAncestry } from './separation-proof';
import { parseVerifiedParentTransaction } from './verified-transaction';
import { SeparationEvidenceError, type SeparationReason } from './separation-error';

// Fixed HTTPS sources; no wallet sessions, xpubs, addresses, PSBTs or broadcast.
// Trust model: two independently operated explorer chain views over TLS, NOT a
// locally validated header chain. A disagreement or outage fails closed.
const CHECKPOINT_HASH = '00000000000000000001d82da6ecccf08e07afa383f9212b0e1b95cc72430c00';
const HASH = /^[0-9a-f]{64}$/;
const unavailable = (reason: SeparationReason = 'INVALID_PROOF'): never => {
  throw new SeparationEvidenceError(reason, reason === 'INVALID_PROOF' ? 'EVIDENCE_CHECK' : undefined);
};

// Annotate synchronous evidence decoding/check failures without changing the
// verifier's decision or retaining the underlying error (which may contain data).
function checkedProof<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof SeparationEvidenceError) throw error;
    throw new SeparationEvidenceError('INVALID_PROOF', 'PROOF_CHECK');
  }
}

function parseMetadata(value: string): any {
  try {
    return JSON.parse(value);
  } catch {
    return unavailable();
  }
}

function chainEvidence(requestLimit: number, assertAuthorized: () => void) {
  // Collection has an elapsed-time budget independent of the phone’s wall clock.
  const deadline = performance.now() + 45000;
  let requests = 0;
  let bytes = 0;
  const request = async (host: string, path: string, limit = 16384) => {
    assertAuthorized();
    if (++requests > requestLimit || performance.now() >= deadline) unavailable('DEADLINE');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(8000, deadline - performance.now()));
    try {
      const response = await getSeparationHTTPResponse(host + path, limit, controller.signal);
      const text = response.body.trim();
      bytes += text.length;
      assertAuthorized();
      if (text.length > limit || bytes > 16000000) unavailable();
      if (performance.now() >= deadline) unavailable('DEADLINE');
      return { body: text, serverTime: response.serverTime };
    } finally {
      clearTimeout(timer);
    }
  };
  const get = async (host: string, path: string, limit = 16384): Promise<string> => (await request(host, path, limit)).body;
  const json = async (path: string): Promise<any> => parseMetadata(await get(EVIDENCE, path));
  const agreedHashAt = async (height: number) => {
    const [hash, anchor] = await Promise.all([get(EVIDENCE, '/block-height/' + height), get(ANCHOR, '/block-height/' + height)]);
    if (!HASH.test(hash) || !HASH.test(anchor)) unavailable();
    if (hash !== anchor) unavailable('DISAGREEMENT');
    return hash;
  };
  const tip = async () => {
    const values = await Promise.all([request(EVIDENCE, '/blocks/tip/height'), request(ANCHOR, '/blocks/tip/height')]);
    if (values.some(value => !/^\d{1,9}$/.test(value.body))) unavailable();
    const heights = values.map(value => Number(value.body));
    if (Math.min(...heights) < CHECKPOINT_HEIGHT) unavailable();
    if (Math.abs(heights[0] - heights[1]) > 2) unavailable('DISAGREEMENT');
    const height = Math.min(...heights);
    const hash = await agreedHashAt(height);
    const header = await get(EVIDENCE, '/block/' + hash + '/header', 160);
    if (!/^[0-9a-f]{160}$/i.test(header)) unavailable();
    if (
      !hasFreshTipTime(
        header,
        values.map(value => value.serverTime),
      )
    )
      unavailable('STALE');
    const computedHash = Buffer.from(crypto.hash256(Buffer.from(header, 'hex')))
      .reverse()
      .toString('hex');
    if (computedHash !== hash) unavailable();
    return height;
  };
  return { get, json, agreedHashAt, tip, deadline };
}

export async function verifyPublicFundingSeparation(funding: Transaction[], assertAuthorized: () => void): Promise<void> {
  assertAuthorized();
  if (!funding.length || funding.length > 64) unavailable();
  // Validate the complete bounded batch before any network request. Budget for
  // every candidate input, proof/metadata lookups and the final anchor recheck;
  // a fixed 128-call limit incorrectly rejected valid larger coin selections.
  if (funding.some(parent => parent.isCoinbase() || !parent.ins.length || parent.ins.length > 64)) unavailable();
  // Two checkpoint reads and five requests for each of the opening and closing tip checks.
  const requestLimit = 12 + funding.reduce((total, parent) => total + parent.ins.length + 9, 0);
  const { get, json, agreedHashAt, tip } = chainEvidence(requestLimit, assertAuthorized);
  if ((await agreedHashAt(CHECKPOINT_HEIGHT)) !== CHECKPOINT_HASH) unavailable();
  const startTip = await tip();
  const anchors = new Map<number, string>();
  for (const parent of funding) {
    let verified = false;
    for (const input of parent.ins) {
      const id = Buffer.from(input.hash).reverse().toString('hex');
      const spent = await json(`/tx/${id}/outspend/${input.index}`);
      if (!spent || typeof spent.spent !== 'boolean') unavailable();
      if (!spent.spent) continue;
      if (!HASH.test(spent.txid) || !spent.status || typeof spent.status.confirmed !== 'boolean') unavailable();
      if (!spent.status.confirmed || spent.txid === parent.getId()) continue;
      const height = spent.status.block_height;
      const blockHash = spent.status.block_hash;
      if (!Number.isSafeInteger(height) || height < CHECKPOINT_HEIGHT || !HASH.test(blockHash)) unavailable();
      if (startTip - height + 1 < 6) continue;
      const [rawTransaction, merkle, header] = await Promise.all([
        get(EVIDENCE, `/tx/${spent.txid}/hex`, 2000000),
        json(`/tx/${spent.txid}/merkle-proof`),
        get(EVIDENCE, `/block/${blockHash}/header`, 160),
      ]);
      checkedProof(() => parseVerifiedParentTransaction(spent.txid, rawTransaction));
      if (merkle?.block_height !== height) unavailable();
      if ((await agreedHashAt(height)) !== blockHash) unavailable();
      const blockViews = await Promise.all([get(EVIDENCE, `/block/${blockHash}`), get(ANCHOR, `/block/${blockHash}`)]);
      const blocks = blockViews.map(parseMetadata);
      if (
        blocks.some(
          block =>
            block.id !== blockHash ||
            block.height !== height ||
            !Number.isSafeInteger(block.tx_count) ||
            block.tx_count < 2 ||
            block.tx_count > 1000000,
        ) ||
        blocks[0].tx_count !== blocks[1].tx_count
      )
        unavailable();
      checkedProof(() =>
        verifyFundingConflict(
          parent,
          {
            rawTransaction,
            header,
            position: merkle.pos,
            merkle: merkle.merkle,
          },
          {
            height,
            blockHash,
            tipHeight: startTip,
            txCount: blocks[1].tx_count,
          },
        ),
      );
      if (anchors.has(height) && anchors.get(height) !== blockHash) unavailable();
      anchors.set(height, blockHash);
      verified = true;
      break;
    }
    if (!verified) unavailable();
  }
  // No cached permission: re-read the anchoring heights after all proofs, and
  // run this whole service again immediately before the XBT broadcast call.
  const endTip = await tip();
  for (const [height, hash] of anchors) {
    if (endTip - height + 1 < 6) unavailable();
    if ((await agreedHashAt(height)) !== hash) unavailable();
  }
  assertAuthorized();
}

async function proveShaReward(
  { get, json, agreedHashAt, tip }: ReturnType<typeof chainEvidence>,
  selected: { txid: string; vout: number },
  ancestry: readonly string[],
  height: number,
  minimumDepth: number,
) {
  if ((await agreedHashAt(CHECKPOINT_HEIGHT)) !== CHECKPOINT_HASH) unavailable();
  const tipHeight = await tip();
  if (tipHeight - height + 1 < minimumDepth) unavailable('NEGATIVE_PROOF');
  const blockHash = await agreedHashAt(height);
  const endpoint = '/block/' + blockHash;
  const [id, header, evidenceBlock, anchorBlock] = await Promise.all([
    get(EVIDENCE, endpoint + '/txid/0', 64),
    get(EVIDENCE, endpoint + '/header', 160),
    json(endpoint),
    get(ANCHOR, endpoint).then(parseMetadata),
  ]);
  if (
    !HASH.test(id) ||
    [evidenceBlock, anchorBlock].some(block => block?.id !== blockHash || block.height !== height) ||
    evidenceBlock.tx_count !== anchorBlock.tx_count
  )
    unavailable();
  const [rawTransaction, branch] = await Promise.all([get(EVIDENCE, '/tx/' + id + '/hex', 2000000), json('/tx/' + id + '/merkle-proof')]);
  checkedProof(() => parseVerifiedParentTransaction(id, rawTransaction));
  if (branch?.block_height !== height || branch.pos !== 0) unavailable();
  const reward = checkedProof(() =>
    verifyMinedAncestry(
      selected,
      ancestry,
      { rawTransaction, header, position: branch.pos, merkle: branch.merkle },
      { height, tipHeight, blockHash, txCount: evidenceBlock.tx_count },
    ),
  );
  return { reward, blockHash };
}

/** Minimum confirmations for the SHA-256 reward used to protect a mixed-input send. */
export const MIN_SHA256_REWARD_DEPTH = 100;

/**
 * Verifies that `selected` cannot exist on the agreed SHA-256 chain
 * because its hash-linked ancestry ends in a reward that chain does not contain at the same height.
 * XBT inclusion, maturity and tip are deliberately not inputs: the ancestry is bound by txid to the wallet's own
 * outpoint, and a spend that XBT consensus rejects cannot confirm on XBT. They affect liveness, not exclusivity.
 */
export async function verifyPublicExclusiveSeparation(
  selected: { txid: string; vout: number },
  ancestry: readonly string[],
  height: number,
  assertAuthorized: () => void,
): Promise<void> {
  assertAuthorized();
  if (!Number.isSafeInteger(height) || height < CHECKPOINT_HEIGHT || height >= SHA256_REWARD_HEIGHT_EXCLUSIVE_LIMIT) unavailable();
  // Reserve limited headroom for future evidence reads; retain the elapsed and byte bounds.
  const evidence = chainEvidence(26, assertAuthorized);
  const { tip, agreedHashAt } = evidence;
  const { blockHash } = await proveShaReward(evidence, selected, ancestry, height, MIN_SHA256_REWARD_DEPTH);
  // Same recheck as the funding proofs: the agreed block at this height must still be the one proven.
  const closingHeight = await tip();
  if (closingHeight - height + 1 < MIN_SHA256_REWARD_DEPTH) unavailable('NEGATIVE_PROOF');
  if ((await agreedHashAt(height)) !== blockHash) unavailable('DISAGREEMENT');
  assertAuthorized();
}
