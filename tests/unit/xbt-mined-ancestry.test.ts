import { fixture, reward } from '../helpers/mined-ancestry-fixture';
import { Psbt, Transaction, crypto } from 'bitcoinjs-lib';
import { verifyMinedAncestry } from '../../class/xbt/separation-proof';
import { verifyPublicExclusiveSeparation } from '../../class/xbt/separation-service';
import { assertStandardHardwareResult, requestFundingInputs } from '../../class/xbt/standard-hardware';
import regtestControl from '../fixtures/xbt-bitcoin-regtest-rejection.json';

test('verifies a reward descendant against a different position-zero SHA-256 reward', () => {
  const f = fixture();
  expect(() => verifyMinedAncestry(f.selected, f.path, f.proof, f.anchor)).not.toThrow();
});

test('bounds the same-height reward comparison to the known unique post-fork range', () => {
  for (const height of [961_640, 1_983_701]) {
    const f = fixture(height);
    expect(verifyMinedAncestry(f.selected, f.path, f.proof, f.anchor).getId()).toBe(f.mined.getId());
  }
  for (const height of [209_921, 490_897, 961_639, 1_983_702, 1_983_703]) {
    const f = fixture(height);
    expect(() => verifyMinedAncestry(f.selected, f.path, f.proof, f.anchor)).toThrow();
  }
});

test('rejects out-of-range reward heights before either chain reference is queried', async () => {
  const f = fixture();
  const network = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected reference query'));
  try {
    for (const height of [961_639, 1_983_702]) {
      await expect(verifyPublicExclusiveSeparation(f.selected, f.path, height, () => {})).rejects.toThrow('separation');
    }
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
});

test('checks parsed ancestry links with the mobile Buffer implementation', () => {
  const f = fixture();
  const unrelated = reward(3).toHex();
  const originalBuffer = global.Buffer;
  try {
    global.Buffer = require('buffer/').Buffer;
    expect(Buffer.isBuffer(Transaction.fromHex(f.path[0]).ins[0].hash)).toBe(false);
    expect(verifyMinedAncestry(f.selected, f.path, f.proof, f.anchor).getId()).toBe(f.mined.getId());
    expect(() => verifyMinedAncestry(f.selected, [f.path[0], unrelated], f.proof, f.anchor)).toThrow('separation');
  } finally {
    global.Buffer = originalBuffer;
  }
});

test('refuses the same reward and invalid spend edges', () => {
  const f = fixture();
  expect(() => verifyMinedAncestry({ txid: f.canonical.getId(), vout: 0 }, [f.canonical.toHex()], f.proof, f.anchor)).toThrow();
  expect(() => verifyMinedAncestry(f.selected, [f.spend.toHex(), reward(3).toHex()], f.proof, f.anchor)).toThrow();
  expect(() => verifyMinedAncestry({ ...f.selected, vout: 1 }, f.path, f.proof, f.anchor)).toThrow();
  f.spend.ins[0].index = 1;
  expect(() => verifyMinedAncestry({ txid: f.spend.getId(), vout: 0 }, [f.spend.toHex(), f.mined.toHex()], f.proof, f.anchor)).toThrow();
});

test('a valid two-input standard return accepted by SHA-256 does not establish mined separation', () => {
  const funding = Transaction.fromHex(regtestControl.fixture.fundingHex);
  const signedHex = regtestControl.signed.bitcoinControlHex;
  const signed = Transaction.fromHex(signedHex);
  const request = new Psbt().setVersion(signed.version).setLocktime(signed.locktime);
  for (const input of signed.ins) {
    request.addInput({
      hash: input.hash,
      index: input.index,
      sequence: input.sequence,
      nonWitnessUtxo: Buffer.from(funding.toBuffer()),
      witnessUtxo: funding.outs[input.index],
      sighashType: Transaction.SIGHASH_ALL,
    });
  }
  for (const output of signed.outs) request.addOutput(output);
  expect(regtestControl.receipts.bitcoinControlHex.allowed).toBe(true);
  expect(regtestControl.bitcoinControlConfirmations).toBeGreaterThan(0);
  expect(assertStandardHardwareResult(signedHex, request).getId()).toBe(regtestControl.receipts.bitcoinControlHex.txid);

  const evidence = fixture();
  const inputs = requestFundingInputs(request);
  expect(inputs).toHaveLength(2);
  for (const input of inputs) {
    expect(() => verifyMinedAncestry(input, [funding.toHex(), evidence.mined.toHex()], evidence.proof, evidence.anchor)).toThrow('separation');
  }
});

test('a mixed-input transaction depends on its mined input even when it is the second input', () => {
  const f = fixture();
  const ordinary = new Transaction();
  ordinary.addInput(Buffer.alloc(32, 7), 0);
  ordinary.addOutput(Buffer.from([0x51]), 50000n);
  const mixed = new Transaction();
  mixed.addInput(ordinary.getHash(), 0);
  mixed.addInput(f.spend.getHash(), 0);
  mixed.addOutput(Buffer.from([0x51]), 120000n);
  const selected = { txid: mixed.getId(), vout: 0 };
  expect(verifyMinedAncestry(selected, [mixed.toHex(), ...f.path], f.proof, f.anchor).getId()).toBe(f.mined.getId());
  expect(() => verifyMinedAncestry(selected, [mixed.toHex(), ordinary.toHex(), f.mined.toHex()], f.proof, f.anchor)).toThrow();
});

test('accepts a complete 64-transaction mining path and rejects a longer or truncated path', () => {
  const f = fixture();
  const chain = [f.mined];
  for (let i = 1; i <= 64; i++) {
    const next = new Transaction();
    next.addInput(chain[i - 1].getHash(), 0);
    next.addOutput(Buffer.from([0x51]), 100000n - BigInt(i));
    chain.push(next);
  }
  const path = chain.map(tx => tx.toHex()).reverse();
  expect(verifyMinedAncestry({ txid: chain[63].getId(), vout: 0 }, path.slice(1), f.proof, f.anchor).getId()).toBe(f.mined.getId());
  const selected = { txid: chain[64].getId(), vout: 0 };
  expect(() => verifyMinedAncestry(selected, path, f.proof, f.anchor)).toThrow();
  expect(() => verifyMinedAncestry(selected, path.slice(0, 64), f.proof, f.anchor)).toThrow();
});

test('witness differences alone cannot distinguish the two reward outpoints', () => {
  const f = fixture();
  const otherWitness = Transaction.fromHex(f.canonical.toHex());
  otherWitness.setWitness(0, [Buffer.alloc(32, 5)]);
  expect(otherWitness.toHex()).not.toBe(f.canonical.toHex());
  expect(otherWitness.getId()).toBe(f.canonical.getId());
  expect(() => verifyMinedAncestry({ txid: otherWitness.getId(), vout: 0 }, [otherWitness.toHex()], f.proof, f.anchor)).toThrow();
});

test('refuses a stale or replaced anchor, wrong height, position or branch', () => {
  const { selected, path, proof, anchor } = fixture();
  for (const changed of [
    { ...anchor, tipHeight: 975004 },
    { ...anchor, blockHash: '00'.repeat(32) },
    { ...anchor, height: 974999 },
  ])
    expect(() => verifyMinedAncestry(selected, path, proof, changed)).toThrow();
  for (const changed of [
    { ...proof, position: 1 },
    { ...proof, merkle: ['00'.repeat(32)] },
  ])
    expect(() => verifyMinedAncestry(selected, path, changed, anchor)).toThrow();
});

test('a fresh proof after a reorg fails if the replacement block includes the same reward', () => {
  const f = fixture();
  verifyMinedAncestry(f.selected, f.path, f.proof, f.anchor);
  const replacement = Buffer.alloc(80);
  replacement.set(f.mined.getHash(), 36);
  const anchor = { ...f.anchor, blockHash: Buffer.from(crypto.hash256(replacement)).reverse().toString('hex'), txCount: 1 };
  const proof = { rawTransaction: f.mined.toHex(), header: replacement.toString('hex'), merkle: [], position: 0 };
  expect(() => verifyMinedAncestry(f.selected, f.path, proof, anchor)).toThrow();
  expect(() => verifyMinedAncestry(f.selected, f.path, f.proof, anchor)).toThrow();
});
