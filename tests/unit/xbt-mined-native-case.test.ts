import { Buffer as BrowserBuffer } from 'buffer/';
import { NativeModules } from 'react-native';
import { readIndependentXbtTip } from '../../class/xbt/separation-http.native';
import { payments, Psbt, Transaction } from 'bitcoinjs-lib';
import signingFixture from '../fixtures/xbt-mined-hardware-request.json';
import { verifyPublicMinedSeparation } from '../../class/xbt/separation-service';
import { fixture } from '../helpers/mined-ancestry-fixture';
import { verifyMinedRequestFunding } from '../../class/xbt/mined-request-funding';
import { verifyPhysicalKeystoneReturn, syntheticMinedRequest, verifySignedControlRejected, verifySyntheticOneXbtRequest } from '../native/mined-ancestry-protected-case';
jest.mock('../../class/xbt/separation-http', () => require('../native/mined-ancestry-offline-http'));

test('the simulator fixture accepts the funded request and rejects the replacement tip', async () => {
  await expect(verifySyntheticOneXbtRequest()).resolves.toEqual({
    unsignedOneXbtVerified: true,
    replacedTipRejected: true,
  });
});

test('the remaining path proves the selected outpoint when history omits an unrelated parent', async () => {
  await expect(verifySyntheticOneXbtRequest({ omitSharedParent: true })).resolves.toEqual({
    unsignedOneXbtVerified: true,
    replacedTipRejected: true,
  });
});

test('covers both selected outpoints and reads fresh evidence for each new review', async () => {
  const { request, collect, readTip } = syntheticMinedRequest({
    omitSharedParent: true,
    twoInputs: true,
  });
  const checked = jest.fn(collect);
  const tip = jest.fn(readTip);
  for (let review = 0; review < 2; review++) await verifyMinedRequestFunding(request, checked, tip, () => {});
  expect(checked.mock.calls.map(([point]) => point.vout)).toEqual([0, 1, 0, 1]);
  expect(tip).toHaveBeenCalledTimes(8);
});

test.each(['amount', 'script'])('refuses an incorrect second input %s after validating the first coin', async field => {
  const { request, collect, readTip } = syntheticMinedRequest({
    twoInputs: true,
  });
  const altered = new Psbt();
  request.txInputs.forEach((input, i) => {
    const original = request.data.inputs[i].witnessUtxo!;
    const script = Buffer.from(original.script);
    if (i === 1 && field === 'script') script[script.length - 1] ^= 1;
    const value = original.value + (i === 1 && field === 'amount' ? 1n : 0n);
    altered.addInput({
      hash: input.hash,
      index: input.index,
      witnessUtxo: { script, value },
    });
  });
  request.txOutputs.forEach(output => altered.addOutput(output));
  const tip = jest.fn(readTip);
  await expect(verifyMinedRequestFunding(altered, collect, tip, () => {})).rejects.toThrow('does not match');
  expect(tip).toHaveBeenCalledTimes(2);
});

test('a tip replacement between coins invalidates the whole request', async () => {
  const first = syntheticMinedRequest({ twoInputs: true });
  const next = syntheticMinedRequest({ twoInputs: true, tipNonce: 1 });
  expect(first.request.toBase64()).toBe(next.request.toBase64());
  expect(await first.readTip()).not.toEqual(await next.readTip());
  await verifyMinedRequestFunding(next.request, next.collect, next.readTip, () => {});
  const collect = jest.fn(first.collect).mockImplementationOnce(first.collect).mockImplementationOnce(next.collect);
  const tip = jest.fn(next.readTip).mockImplementationOnce(first.readTip).mockImplementationOnce(first.readTip);
  await expect(verifyMinedRequestFunding(first.request, collect, tip, () => {})).rejects.toThrow(/separation/i);
  expect(tip).toHaveBeenCalledTimes(3);
});

test('the final coin rechecks prior SHA-256 rewards against the current chain', async () => {
  const { request, collect, readTip } = syntheticMinedRequest();
  const point = { txid: Buffer.from(request.txInputs[0].hash).reverse().toString('hex'), vout: 0 };
  const evidence = await collect(point);
  const verifyFinal = (shaRewards: Map<number, string>) =>
    verifyPublicMinedSeparation(point, evidence.path, evidence.height, evidence.xbtReward, readTip, () => {}, { shaRewards, finalInput: true });

  const other = fixture(979919, true).anchor;
  const good = new Map([[other.height, other.blockHash]]);
  await verifyFinal(good);
  expect(good.get(evidence.height)).toBe(fixture(evidence.height, true).anchor.blockHash);
  for (const height of [other.height, evidence.height]) {
    const replaced = new Map([[height, 'ff'.repeat(32)]]);
    await expect(verifyFinal(replaced)).rejects.toThrow(/separation/i);
    expect(replaced.get(height)).toBe('ff'.repeat(32));
  }
});

test('a changed recipient list during review invalidates the request', async () => {
  const { request, collect, readTip } = syntheticMinedRequest();
  const changed = async () => {
    request.addOutput({ script: Buffer.from([0x51]), value: 1n });
    return readTip();
  };
  await expect(verifyMinedRequestFunding(request, collect, changed, () => {})).rejects.toThrow('request changed');
});

test.each(['pre-expiry', 'rolling'] as const)(
  'accepts the first mature spend under the %s rule',
  async rewardEra => {
    const { request, collect, readTip } = syntheticMinedRequest({
      rewardEra,
      omitSharedParent: true,
    });
    await verifyMinedRequestFunding(request, collect, readTip, () => {});
  },
  90000,
);

test.each(['pre-expiry', 'rolling'] as const)(
  'rejects an early spend under the %s rule even after the tip matures',
  async rewardEra => {
    const { request, collect, readTip } = syntheticMinedRequest({
      rewardEra,
      earlySpend: true,
    });
    await expect(verifyMinedRequestFunding(request, collect, readTip, () => {})).rejects.toThrow(/separation/i);
  },
  90000,
);

test('matches a typed-array funding script with the mobile Buffer implementation', async () => {
  const original = global.Buffer;
  const { request, collect, readTip } = syntheticMinedRequest();
  try {
    global.Buffer = BrowserBuffer as unknown as typeof Buffer;
    await verifyMinedRequestFunding(request, collect, readTip, () => {});
  } finally {
    global.Buffer = original;
  }
});

test('the protected request rechecks the native reference and blocks an unavailable or replaced tip', async () => {
  const original = NativeModules.RedWalletSeparationHTTP;
  const { request, collect, readTip } = syntheticMinedRequest();
  const bridge = { readXbtTip: jest.fn((_id: string) => readTip()), cancel: jest.fn() };
  try {
    NativeModules.RedWalletSeparationHTTP = bridge;
    await verifyMinedRequestFunding(request, collect, readIndependentXbtTip, () => {});
    expect(bridge.readXbtTip).toHaveBeenCalledTimes(2);
    const ids = bridge.readXbtTip.mock.calls.map(([id]) => id);
    expect(new Set(ids).size).toBe(2);
    const replaced = { ...(await readTip()), hash: 'ff'.repeat(32) };
    bridge.readXbtTip.mockImplementationOnce(readTip).mockResolvedValueOnce(replaced);
    await expect(verifyMinedRequestFunding(request, collect, readIndependentXbtTip, () => {})).rejects.toThrow(/separation/i);
    delete NativeModules.RedWalletSeparationHTTP;
    await expect(verifyMinedRequestFunding(request, collect, readIndependentXbtTip, () => {})).rejects.toThrow(/separation/i);
  } finally {
    NativeModules.RedWalletSeparationHTTP = original;
  }
});

test('valid public standard signatures cannot submit with proof from another send', async () => {
  await expect(verifySignedControlRejected()).resolves.toBe(true);
});

test('the reproducible offline hardware request proves its own funding before signing', async () => {
  const { request, collect, readTip } = syntheticMinedRequest({ preparedHardwareRequest: true });
  expect(request.toBase64()).toBe(signingFixture.unsignedPsbt);
  const input = request.data.inputs[0];
  const origin = input.bip32Derivation![0];
  expect(origin.path).toBe(signingFixture.inputPath);
  expect(Buffer.from(origin.masterFingerprint).toString('hex')).toBe('73c5da0a');
  expect(input.sighashType).toBe(Transaction.SIGHASH_ALL);
  expect(Buffer.from(input.witnessUtxo!.script)).toEqual(Buffer.from(payments.p2wpkh({ pubkey: origin.pubkey }).output!));
  expect(input.partialSig).toBeUndefined();
  expect(input.finalScriptWitness).toBeUndefined();
  expect(request.txOutputs).toHaveLength(1);
  expect(request.txOutputs[0].value).toBe(100000000n);
  expect(input.witnessUtxo!.value - request.txOutputs[0].value).toBe(BigInt(signingFixture.feeSats));
  await verifyMinedRequestFunding(request, collect, readTip, () => {});
});

test('physical Keystone return passes fresh proof and is blocked after a tip replacement', async () => {
  await expect(verifyPhysicalKeystoneReturn()).resolves.toBe(true);
});
