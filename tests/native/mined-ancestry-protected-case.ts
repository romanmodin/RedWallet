import { crypto, Psbt, Transaction } from 'bitcoinjs-lib';
import { xbtV2BlockHash } from '../../class/xbt/block-header-hash';
import { collectMinedXbtEvidence } from '../../class/xbt/mined-ancestry-evidence';
import { discoverMinedAncestry } from '../../class/xbt/mined-ancestry-discovery';
import { submitMinedHardwareResult, verifyMinedRequestFunding } from '../../class/xbt/mined-request-funding';
import { assertStandardHardwareResult } from '../../class/xbt/standard-hardware';
import physicalReturn from '../fixtures/xbt-mined-keystone-return.json';
import publicControl from '../fixtures/xbt-bitcoin-regtest-rejection.json';
import signingFixture from '../fixtures/xbt-mined-hardware-request.json';
import { fixture, linkParents, reward } from '../helpers/mined-ancestry-fixture';

type FundingCase = {
  omitSharedParent?: boolean;
  twoInputs?: boolean;
  tipNonce?: number;
  rewardEra?: 'post-expiry' | 'pre-expiry' | 'rolling';
  earlySpend?: boolean;
  preparedHardwareRequest?: boolean | 'physical';
};

// Both chains and the independent tip reader are fixtures. No signer or network.
export function syntheticMinedRequest({
  omitSharedParent = false,
  twoInputs = false,
  tipNonce = 0,
  rewardEra = 'post-expiry',
  earlySpend = false,
  preparedHardwareRequest = false,
}: FundingCase = {}) {
  const height = rewardEra === 'rolling' ? 979919 : 975000;
  const parentMedianTime = rewardEra === 'post-expiry' ? 1819756800 : 1790000000;
  const firstSpendDepth = {
    'post-expiry': 100,
    'pre-expiry': 6480,
    rolling: 25920,
  }[rewardEra];
  const spendDepth = firstSpendDepth - (earlySpend ? 1 : 0);
  const tipDepth = firstSpendDepth + 5;
  const f = fixture(height, true);
  const request = preparedHardwareRequest ? Psbt.fromBase64(preparedHardwareRequest === 'physical' ? physicalReturn.unsignedPsbt : signingFixture.unsignedPsbt) : new Psbt();
  if (preparedHardwareRequest) {
    f.spend = Transaction.fromBuffer(request.data.inputs[0].nonWitnessUtxo!);
    if ((preparedHardwareRequest !== 'physical' && f.spend.getId() !== signingFixture.selectedFundingTxid) || f.mined.toHex() !== signingFixture.minedRewardHex ||
        f.sharedReward.toHex() !== signingFixture.sharedParentHex) throw new Error('Prepared hardware fixture ancestry mismatch');
  } else {
    if (twoInputs) {
      f.spend.outs[0].value -= 50000000n;
      f.spend.addOutput(f.spend.outs[0].script, 50000000n);
    }
    f.spend.outs.forEach((output, index) => request.addInput({ hash: f.spend.getId(), index, witnessUtxo: output }));
    request.addOutput({ script: Buffer.from([0x51]), value: 100000000n });
    request.addOutput({ script: f.spend.outs[0].script, value: 99999000n });
  }
  const rewardHeader = Buffer.alloc(164);
  rewardHeader.writeUInt32LE(0x80000000);
  rewardHeader.writeInt32LE(height, 128);
  rewardHeader.writeUInt16LE(1, 108);
  rewardHeader.set(f.mined.getHash(), 36);
  const blocks = linkParents(rewardHeader, parentMedianTime).reverse();
  blocks.push(rewardHeader.toString('hex'));
  let hash = xbtV2BlockHash(rewardHeader);
  const sibling = reward(8, height + spendDepth);
  for (let i = 1; i <= tipDepth; i++) {
    const child = Buffer.alloc(164);
    child.writeUInt32LE(0x80000000);
    child.writeInt32LE(height + i, 128);
    child.set(Buffer.from(hash, 'hex').reverse(), 4);
    if (i === spendDepth) {
      child.writeUInt16LE(2, 108);
      child.set(crypto.hash256(Buffer.concat([sibling.getHash(), f.spend.getHash()])), 36);
    }
    if (i === tipDepth) child.writeUInt32LE(tipNonce, 76);
    hash = xbtV2BlockHash(child);
    blocks.push(child.toString('hex'));
  }
  const raw = Object.fromEntries([f.spend, f.mined, f.sharedReward].map(tx => [tx.getId(), tx.toHex()]));
  if (omitSharedParent) delete raw[f.sharedReward.getId()];
  const current = () => {};
  const collect = async (selected: { txid: string; vout: number }) => {
    const read = async (ids: string[]) => Object.fromEntries(ids.filter(id => id in raw).map(id => [id, raw[id]]));
    const paths = [];
    for await (const path of discoverMinedAncestry(selected, read, current)) paths.push(path);
    if (paths.length !== 1) throw new Error('Expected a single synthetic mining path');
    const [candidate] = paths;
    const rewardPoint = {
      txid: Transaction.fromHex(candidate.path[candidate.path.length - 1]).getId(),
      height: candidate.height,
    };
    const evidence = await collectMinedXbtEvidence(
      rewardPoint,
      { txid: selected.txid, height: height + spendDepth },
      height + tipDepth,
      async (method, [id, arg]) => {
        if (method === 'blockchain.block.headers') {
          const index = Number(id) - height + 11;
          const batch = blocks.slice(index, index + Math.min(rewardEra === 'rolling' ? 256 : 30, Number(arg)));
          return { count: batch.length, hex: batch.join('') };
        }
        if (id === f.mined.getId() && arg === height) return { pos: 0, block_height: height, merkle: [] };
        if (id === selected.txid && arg === height + spendDepth) return { pos: 1, block_height: arg, merkle: [sibling.getId()] };
        throw new Error('Unexpected fixture transaction');
      },
      current,
    );
    return {
      path: candidate.path,
      height: candidate.height,
      xbtReward: evidence,
    };
  };
  const readTip = async () => ({ height: height + tipDepth, hash });
  return { request, collect, readTip };
}

export async function verifySyntheticOneXbtRequest({ omitSharedParent = false } = {}) {
  const { request, collect, readTip } = syntheticMinedRequest({
    omitSharedParent,
  });
  const current = () => {};
  await verifyMinedRequestFunding(request, collect, readTip, current);
  try {
    await verifyMinedRequestFunding(request, collect, async () => ({ ...(await readTip()), hash: '11'.repeat(32) }), current);
  } catch (error) {
    if (error instanceof Error && error.message.includes('separation')) return { unsignedOneXbtVerified: true, replacedTipRejected: true };
    throw error;
  }
  throw new Error('Accepted obsolete mining proof');
}

// The checked-in SHA-256 regtest control has real standard signatures over two
// synthetic inputs. Its funding has no proven post-fork XBT mining ancestry.
export async function verifySignedControlRejected() {
  const hex = publicControl.signed.bitcoinControlHex;
  const signed = Transaction.fromHex(hex);
  const parent = Transaction.fromHex(publicControl.fixture.fundingHex);
  const request = new Psbt().setVersion(signed.version).setLocktime(signed.locktime);
  for (const input of signed.ins) {
    request.addInput({
      hash: input.hash,
      index: input.index,
      sequence: input.sequence,
      nonWitnessUtxo: parent.toBuffer(),
      witnessUtxo: parent.outs[input.index],
      sighashType: Transaction.SIGHASH_ALL,
    });
  }
  signed.outs.forEach(output => request.addOutput(output));
  if (assertStandardHardwareResult(hex, request).getId() !== signed.getId()) throw new Error('Signed control did not round-trip');
  const unrelated = syntheticMinedRequest();
  let freshReads = 0;
  let submissions = 0;
  const submit = async () => {
    submissions++;
    return signed.getId();
  };
  const collect = async (point: { txid: string; vout: number }) => {
    if (point.txid !== parent.getId()) throw new Error('Wrong control input');
    freshReads++;
    // Offer a valid proof from a different send at the correct boundary.
    return unrelated.collect({ txid: Buffer.from(unrelated.request.txInputs[0].hash).reverse().toString('hex'), vout: 0 });
  };
  try {
    await submitMinedHardwareResult(hex, request, collect, unrelated.readTip, () => {}, submit);
  } catch (error) {
    if (freshReads === 1 && submissions === 0 && error instanceof Error && error.message.includes('does not match the requested txid')) {
      return true;
    }
    throw error;
  }
  throw new Error('Accepted ordinary funding with unrelated mining evidence');
}

export async function verifyPhysicalKeystoneReturn() {
  const { request, collect, readTip } = syntheticMinedRequest({ preparedHardwareRequest: 'physical' });
  const current = () => {};
  const hex = physicalReturn.signedHex;
  await verifyMinedRequestFunding(request, collect, readTip, current);
  const result = await submitMinedHardwareResult(hex, request, collect, readTip, current, async bytes => bytes);
  if (result !== hex) throw new Error('Offline sink received different signed bytes');

  const tip = await readTip();
  let reads = 0;
  let submissions = 0;
  const changedTip = async () => (++reads === 1 ? tip : { ...tip, hash: 'ee'.repeat(32) });
  try {
    await submitMinedHardwareResult(hex, request, collect, changedTip, current, async () => {
      submissions++;
      return hex;
    });
  } catch (error) {
    if (reads === 2 && submissions === 0 && error instanceof Error && /tip changed|separation/i.test(error.message)) return true;
    throw error;
  }
  throw new Error('Accepted a replaced tip for the physical return');
}
