import { Transaction, address, crypto } from 'bitcoinjs-lib';
import { verifyStandardHardwareFunding, type FundingInput, type FundingSource } from '../../class/xbt/standard-hardware';
import { verifyMinedAncestry } from '../../class/xbt/separation-proof';
import { SeparationEvidenceError } from '../../class/xbt/separation-error';
import { fixture, reward } from '../helpers/mined-ancestry-fixture';

// Synthetic transactions only. `exclusive` stands in for verifyPublicExclusiveSeparation with a local SHA-256 anchor.
const p2wpkh = (tag: number) => Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, tag)]);
type Exclusive = NonNullable<FundingSource['exclusive']>;

function world() {
  const f = fixture(); // XBT reward f.mined at 975000; the anchored SHA-256 block has a different reward there
  const exclusiveCoin = new Transaction();
  exclusiveCoin.addInput(f.mined.getHash(), 0);
  exclusiveCoin.addOutput(p2wpkh(1), 70_000n);
  const preForkReward = reward(9, 900_000); // below the fork: the same coin exists on both chains
  const sharedCoin = new Transaction();
  sharedCoin.addInput(preForkReward.getHash(), 0);
  sharedCoin.addOutput(p2wpkh(2), 50_000n);
  const all = [exclusiveCoin, f.mined, sharedCoin, preForkReward];
  const raws: Record<string, string> = Object.fromEntries(all.map(tx => [tx.getId(), tx.toHex()]));
  const asInput = (tx: Transaction): FundingInput => ({
    txid: tx.getId(),
    vout: 0,
    value: Number(tx.outs[0].value),
    address: address.fromOutputScript(tx.outs[0].script),
  });
  const exclusiveInput = asInput(exclusiveCoin);
  const sharedInput = asInput(sharedCoin);
  const proofFor = (shaReward: Transaction) => {
    if (shaReward === f.canonical) return { proof: f.proof, anchor: f.anchor };
    // A replacement block that contains the very same reward as the XBT chain.
    const header = Buffer.alloc(80);
    header.set(shaReward.getHash(), 36);
    return {
      anchor: {
        ...f.anchor,
        blockHash: Buffer.from(crypto.hash256(header)).reverse().toString('hex'),
        txCount: 1,
      },
      proof: {
        rawTransaction: shaReward.toHex(),
        header: header.toString('hex'),
        merkle: [],
        position: 0,
      },
    };
  };
  const exclusiveFor =
    (getReward: () => Transaction): Exclusive =>
    async (point, path, height) => {
      const { proof, anchor } = proofFor(getReward());
      if (height !== anchor.height) throw new Error('wrong reward height');
      verifyMinedAncestry(point, path, proof, anchor);
    };
  const source = (extra: Partial<FundingSource> = {}, missing: string[] = []): FundingSource => ({
    raw: async ids => Object.fromEntries(ids.filter(id => id in raws && !missing.includes(id)).map(id => [id, raws[id]])),
    history: async addresses =>
      Object.fromEntries(
        addresses.map(a => [
          a,
          [exclusiveCoin, sharedCoin].map(tx => ({
            tx_hash: tx.getId(),
            height: 975_010,
          })),
        ]),
      ),
    tip: async () => 975_100,
    ...extra,
  });
  return {
    f,
    exclusiveCoin,
    exclusiveInput,
    sharedInput,
    exclusiveFor,
    source,
  };
}

test.each([false, true])('one XBT-exclusive input protects a request mixed with shared inputs (shared first: %s)', async sharedFirst => {
  const w = world();
  const separation = jest.fn().mockRejectedValue(new Error('The Unified/conflict path must not run'));
  const exclusive = jest.fn(w.exclusiveFor(() => w.f.canonical));
  const inputs = sharedFirst ? [w.sharedInput, w.exclusiveInput] : [w.exclusiveInput, w.sharedInput];
  const proof = await verifyStandardHardwareFunding(inputs, w.source({ exclusive, separation }));
  expect(proof.exclusiveInput).toEqual({
    txid: w.exclusiveInput.txid,
    vout: 0,
  });
  expect(proof.replayCheckSkipped).toBeUndefined();
  expect(separation).not.toHaveBeenCalled();
  expect(exclusive).toHaveBeenCalledWith({ txid: w.exclusiveInput.txid, vout: 0 }, expect.any(Array), 975_000);
});

test('without a proven exclusive input a mixed request still fails closed', async () => {
  const w = world();
  const inputs = [w.sharedInput, w.exclusiveInput];
  await expect(verifyStandardHardwareFunding(inputs, w.source())).rejects.toThrow(); // no hook
  await expect(
    verifyStandardHardwareFunding([w.sharedInput], w.source({ exclusive: w.exclusiveFor(() => w.f.canonical) })),
  ).rejects.toThrow();
});

test('a SHA-256 reward with the same txid is shared, not exclusive', async () => {
  const w = world();
  const exclusive = w.exclusiveFor(() => w.f.mined);
  await expect(verifyStandardHardwareFunding([w.exclusiveInput, w.sharedInput], w.source({ exclusive }))).rejects.toThrow();
});

test('missing ancestry and a reorg before broadcast both revoke the proof', async () => {
  const w = world();
  let shaReward = w.f.canonical;
  const exclusive = w.exclusiveFor(() => shaReward);
  const inputs = [w.exclusiveInput, w.sharedInput];
  await expect(verifyStandardHardwareFunding(inputs, w.source({ exclusive }))).resolves.toMatchObject({
    exclusiveInput: expect.anything(),
  });
  shaReward = w.f.mined; // the replacement block now carries the same reward
  await expect(verifyStandardHardwareFunding(inputs, w.source({ exclusive }))).rejects.toThrow();
  shaReward = w.f.canonical;
  await expect(verifyStandardHardwareFunding(inputs, w.source({ exclusive }, [w.f.mined.getId()]))).rejects.toThrow();
});

test('rechecks the same proven ancestry at broadcast and retries a transient proof failure without rediscovering the tree', async () => {
  const w = world();
  const inputs = [w.exclusiveInput, w.sharedInput];
  const exclusive = jest.fn(w.exclusiveFor(() => w.f.canonical));
  const initial = await verifyStandardHardwareFunding(inputs, w.source({ exclusive }));
  expect(initial.exclusiveAncestry).toBeDefined();
  const raw = jest.fn(w.source().raw);
  exclusive.mockClear();
  exclusive.mockRejectedValueOnce(new SeparationEvidenceError('TRANSPORT'));
  const rechecked = await verifyStandardHardwareFunding(inputs, w.source({ raw, exclusive }), false, initial.exclusiveAncestry);
  expect(rechecked.exclusiveInput).toEqual(initial.exclusiveInput);
  expect(exclusive).toHaveBeenCalledTimes(2);
  expect(exclusive.mock.calls[0]).toEqual(exclusive.mock.calls[1]);
  expect(raw).toHaveBeenCalledTimes(1);
  expect(raw).toHaveBeenCalledWith(inputs.map(input => input.txid));
});

test('a known ancestry cannot authorize a changed input or an unverified current SHA-256 reward', async () => {
  const w = world();
  const initial = await verifyStandardHardwareFunding(
    [w.exclusiveInput, w.sharedInput],
    w.source({ exclusive: w.exclusiveFor(() => w.f.canonical) }),
  );
  const exclusive = jest.fn(w.exclusiveFor(() => w.f.mined));
  await expect(verifyStandardHardwareFunding([w.sharedInput], w.source({ exclusive }), false, initial.exclusiveAncestry)).rejects.toThrow(
    'proven exclusive input is missing',
  );
  expect(exclusive).not.toHaveBeenCalled();
  await expect(
    verifyStandardHardwareFunding([w.exclusiveInput, w.sharedInput], w.source({ exclusive }), false, initial.exclusiveAncestry),
  ).rejects.toMatchObject({ reason: 'NEGATIVE_PROOF' });
  expect(exclusive).toHaveBeenCalledTimes(1);
});

test('the one-send override neither consults nor reuses an exclusive proof', async () => {
  const w = world();
  const exclusive = jest.fn(w.exclusiveFor(() => w.f.canonical));
  const proof = await verifyStandardHardwareFunding([w.exclusiveInput, w.sharedInput], w.source({ exclusive }), true);
  expect(proof.replayCheckSkipped).toBe(true);
  expect(proof.exclusiveInput).toBeUndefined();
  expect(exclusive).not.toHaveBeenCalled();
  const next = await verifyStandardHardwareFunding([w.exclusiveInput, w.sharedInput], w.source({ exclusive }));
  expect(next.replayCheckSkipped).toBeUndefined();
  expect(next.exclusiveInput).toBeDefined();
});

test('SIGHASH_ALL commits to the exclusive outpoint and ANYONECANPAY does not', () => {
  const code = Buffer.from('76a914' + '11'.repeat(20) + '88ac', 'hex');
  const tx = new Transaction();
  tx.addInput(Buffer.alloc(32, 1), 0); // shared on both chains
  tx.addInput(Buffer.alloc(32, 2), 0); // XBT-exclusive
  tx.addOutput(Buffer.from([0x51]), 40_000n);
  const stripped = tx.clone();
  stripped.ins.splice(1, 1); // what a SHA-256 replayer would have to do
  const digest = (t: Transaction, type: number) => Buffer.from(t.hashForWitnessV0(0, code, 50_000n, type)).toString('hex');
  expect(digest(tx, Transaction.SIGHASH_ALL)).not.toBe(digest(stripped, Transaction.SIGHASH_ALL));
  const loose = Transaction.SIGHASH_ALL | Transaction.SIGHASH_ANYONECANPAY;
  expect(digest(tx, loose)).toBe(digest(stripped, loose));
});

test('reports the actual explorer failure instead of the fallback funding-signature error', async () => {
  const w = world();
  const exclusive = jest.fn().mockRejectedValue(new SeparationEvidenceError('TRANSPORT'));
  await expect(verifyStandardHardwareFunding([w.exclusiveInput], w.source({ exclusive }))).rejects.toMatchObject({ reason: 'TRANSPORT' });
  expect(exclusive).toHaveBeenCalledTimes(2);
});

test('reports missing history rather than claiming no eligible ancestry was found', async () => {
  const w = world();
  const exclusive = jest.fn(w.exclusiveFor(() => w.f.canonical));
  await expect(verifyStandardHardwareFunding([w.exclusiveInput], w.source({ exclusive }, [w.f.mined.getId()]))).rejects.toMatchObject({
    reason: 'EVIDENCE_UNAVAILABLE',
  });
  expect(exclusive).not.toHaveBeenCalled();
});

test('never retries a negative proof, malformed evidence or a stale source', async () => {
  const w = world();
  for (const reason of ['NEGATIVE_PROOF', 'INVALID_PROOF', 'STALE'] as const) {
    const exclusive = jest.fn().mockRejectedValue(new SeparationEvidenceError(reason));
    await expect(verifyStandardHardwareFunding([w.exclusiveInput], w.source({ exclusive }))).rejects.toMatchObject({ reason });
    expect(exclusive).toHaveBeenCalledTimes(1);
  }
});

test('reports exhausted ancestry separately from a temporary evidence outage', async () => {
  const w = world();
  const exclusive = jest.fn(w.exclusiveFor(() => w.f.canonical));
  await expect(verifyStandardHardwareFunding([w.sharedInput], w.source({ exclusive }))).rejects.toThrow('NO_ANCESTRY');
  expect(exclusive).not.toHaveBeenCalled();
});
