import { changeAddressFallback } from '../../screen/send/changeAddressFallback';
import * as bitcoin from 'bitcoinjs-lib';
import { ECPairFactory } from 'ecpair';
import ecc from '../../blue_modules/noble_ecc';
import * as BlueElectrum from '../../blue_modules/BlueElectrum';
import { WatchOnlyWallet } from '../../class/wallets/watch-only-wallet';
import { XbtSegwitBech32Wallet } from '../../class/wallets/xbt-segwit-bech32-wallet';
import { signUnifiedP2wpkhInput, finalizeUnifiedP2wpkhInput } from '../../class/xbt/unified-psbt';
import { verifyStandardHardwareFunding, assertStandardHardwareResult } from '../../class/xbt/standard-hardware';
import { SeparationEvidenceError } from '../../class/xbt/separation-error';
import { verifyPublicExclusiveSeparation } from '../../class/xbt/separation-service';
import { reward } from '../helpers/mined-ancestry-fixture';
jest.mock('../../class/xbt/separation-service', () => ({
  verifyPublicFundingSeparation: jest.fn(async (_parents, check) => check()),
  verifyPublicExclusiveSeparation: jest.fn(async () => {
    throw new Error('Unexpected exclusive proof request');
  }),
}));
jest.mock('../../class/xbt/standard-hardware', () => ({
  ...jest.requireActual('../../class/xbt/standard-hardware'),
  STANDARD_HARDWARE_RELEASE_ENABLED: true,
  assertStandardHardwareReleased: jest.fn(),
}));

const ECPair = ECPairFactory(ecc);
const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
function fixture(parentTag = 1, receiveIndex = 0) {
  const cold = new XbtSegwitBech32Wallet();
  cold.setSecret(mnemonic);
  const watch = new WatchOnlyWallet();
  watch.setSecret('[445a39f0/84h/0h/0h]' + cold.getXpub());
  watch.init();
  watch.setUseWithHardwareWalletEnabled(true);
  const receive = watch._getExternalAddressByIndex(receiveIndex);
  const key = ECPair.fromWIF(cold._getWifForAddress(receive)!);
  const ancestor = new bitcoin.Transaction();
  ancestor.addInput(Buffer.alloc(32, parentTag), 0);
  ancestor.addOutput(bitcoin.address.toOutputScript(receive), 200000n);
  const funding = new bitcoin.Psbt();
  funding.addInput({ hash: ancestor.getId(), index: 0, witnessUtxo: ancestor.outs[0], sighashType: 0x21 });
  funding.addOutput({ address: receive, value: 199000n });
  signUnifiedP2wpkhInput(funding, 0, key);
  finalizeUnifiedP2wpkhInput(funding, 0, key.publicKey, (pubkey, hash, sig) => ecc.verify(hash, pubkey, sig));
  const parent = funding.extractTransaction();
  const raws: Record<string, string> = { [parent.getId()]: parent.toHex(), [ancestor.getId()]: ancestor.toHex() };
  const coins = [{ txid: parent.getId(), vout: 0, value: 199000, address: receive, confirmations: 10 }];
  const histories = { [receive]: [{ tx_hash: parent.getId(), height: 1000000 }] };
  const source = {
    raw: async (ids: string[]) => Object.fromEntries(ids.map(id => [id, raws[id]])),
    history: async () => histories,
    tip: async () => 1000009,
    separation: async () => {},
  };
  jest
    .spyOn(watch._hdWalletInstance!, 'getTransactions')
    .mockReturnValue([{ txid: parent.getId(), rawHex: parent.toHex(), confirmations: 10 }] as any);
  const targets = [{ address: cold._getExternalAddressByIndex(1), value: 50000 }];
  const change = watch._getInternalAddressByIndex(0);
  return { cold, watch, receive, key, ancestor, parent, raws, coins, histories, source, targets, change };
}
afterEach(() => jest.restoreAllMocks());

it('derives the indexed internal change address when HD watch-only lookup falls back', () => {
  const { watch, cold } = fixture();
  watch._hdWalletInstance!.next_free_change_address_index = 3;
  expect(watch.isHd()).toBe(true);
  expect(() => watch.getAddress()).toThrow('Should not be used in watch-only HD wallets');
  expect(changeAddressFallback(watch)).toBe(cold._getInternalAddressByIndex(3));
});

it('enrolls only the confirmed protected mode and restores the disabled Standard preference on save failure', async () => {
  const { watch } = fixture();
  watch.setUseWithHardwareWalletEnabled(false);
  watch.setHardwareSigningMode('standard');
  expect(watch.getProtectedHardwareSigningMode()).toBe('standard');
  const save = jest.fn(async () => {});
  await expect(watch.enableProtectedHardwareSigning('unified', save)).rejects.toThrow('Signing mode changed');
  expect(save).not.toHaveBeenCalled();
  save.mockRejectedValueOnce(new Error('save failed'));
  await expect(watch.enableProtectedHardwareSigning('standard', save)).rejects.toThrow('save failed');
  expect(watch.getHardwareSigningMode()).toBe('standard');
  expect(watch.allowSend()).toBe(false);
  await watch.enableProtectedHardwareSigning('standard', save);
  expect(watch.getHardwareSigningMode()).toBe('standard');
  expect(watch.allowSend()).toBe(true);
});

it('discards a confirmed enrollment when a newer hardware setting wins during a successful save', async () => {
  const { watch } = fixture();
  watch.setUseWithHardwareWalletEnabled(false);
  watch.setHardwareSigningMode('standard');
  let finishSave!: () => void;
  const pendingSave = new Promise<void>(resolve => {
    finishSave = resolve;
  });
  const enrollment = watch.enableProtectedHardwareSigning('standard', () => pendingSave);
  watch.setHardwareSigningMode('unified');
  finishSave();
  await expect(enrollment).rejects.toThrow('Signing mode changed');
  expect(watch.getHardwareSigningMode()).toBe('unified');
  expect(watch.allowSend()).toBe(true);
});

it('finishes a proven Unified funding check without searching older history', async () => {
  const f = fixture();
  const raw = jest.fn(f.source.raw);
  const exclusive = jest.fn();
  const separation = jest.fn(f.source.separation);
  const proof = await verifyStandardHardwareFunding(f.coins, { ...f.source, raw, separation, exclusive });
  expect(raw.mock.calls).toEqual([[[f.parent.getId()]], [[f.ancestor.getId()]]]);
  expect(separation).toHaveBeenCalledTimes(1);
  expect(exclusive).not.toHaveBeenCalled();
  expect(proof.replayCheckSkipped).toBeUndefined();
  expect(proof.exclusiveInput).toBeUndefined();
});
it('verifies cryptographic Unified funding rather than a flag alone', async () => {
  const f = fixture();
  await expect(verifyStandardHardwareFunding(f.coins, f.source)).resolves.toHaveProperty('parents');
  const bad = f.parent.clone();
  bad.ins[0].witness[0][8] = (bad.ins[0].witness[0][8] + 1) % 256;
  f.raws[bad.getId()] = bad.toHex();
  await expect(verifyStandardHardwareFunding(f.coins, f.source)).rejects.toThrow();
});
it.each([0, 961639, 1000005, 1000011])('blocks unconfirmed, pre-fork, immature or future funding at %s', async height => {
  const f = fixture();
  f.histories[f.receive][0].height = height;
  await expect(verifyStandardHardwareFunding(f.coins, f.source)).rejects.toThrow('Protection unverified');
});
it('blocks missing ancestors, false input values and missing current tip', async () => {
  const f = fixture();
  await expect(verifyStandardHardwareFunding([{ ...f.coins[0], value: 1 }], f.source)).rejects.toThrow('mismatch');
  await expect(verifyStandardHardwareFunding(f.coins, { ...f.source, tip: async () => null })).rejects.toThrow('tip');
  delete f.raws[f.ancestor.getId()];
  await expect(verifyStandardHardwareFunding(f.coins, f.source)).rejects.toThrow('missing');
});
it('blocks ordinary funding and relabeled ordinary signatures', async () => {
  const f = fixture();
  const standard = new bitcoin.Psbt();
  standard.addInput({ hash: f.ancestor.getId(), index: 0, witnessUtxo: f.ancestor.outs[0], sighashType: 1 });
  standard.addOutput({ address: f.receive, value: 199000n });
  standard.signInput(0, f.key);
  standard.finalizeAllInputs();
  const tx = standard.extractTransaction();
  f.raws[tx.getId()] = tx.toHex();
  await expect(verifyStandardHardwareFunding(f.coins, f.source)).rejects.toThrow();
  tx.ins[0].witness[0][tx.ins[0].witness[0].length - 1] = 0x21;
  f.raws[tx.getId()] = tx.toHex();
  await expect(verifyStandardHardwareFunding(f.coins, f.source)).rejects.toThrow();
});
async function ready() {
  const f = fixture();
  f.watch.setHardwareSigningMode('standard');
  jest.spyOn(BlueElectrum, 'multiGetTransactionByTxid').mockImplementation(f.source.raw as any);
  jest.spyOn(BlueElectrum, 'multiGetHistoryByAddress').mockImplementation(f.source.history as any);
  jest.spyOn(BlueElectrum, 'getReportedBlockTip').mockImplementation(f.source.tip);
  await f.watch.prepareStandardHardwareSigning(f.coins);
  const request = f.watch.createTransaction(f.coins, f.targets, 1, f.change).psbt;
  const signed = request.clone();
  signed.signInput(0, f.key);
  return { ...f, request, signed };
}
it.each([false, true])('accepts standard signatures only for a reviewed proof-gated request (finalized %s)', async finalized => {
  const f = await ready();
  expect(f.request.data.inputs[0].sighashType).toBe(1);
  expect(f.request.data.inputs[0].nonWitnessUtxo).toBeDefined();
  expect(Buffer.from(f.request.data.inputs[0].bip32Derivation![0].masterFingerprint).toString('hex')).toBe('445a39f0');
  if (finalized) f.signed.finalizeAllInputs();
  const tx = f.watch.combinePsbt(f.request, f.signed);
  expect(tx.ins[0].witness[0].at(-1)).toBe(1);
  expect(() => assertStandardHardwareResult(tx.toHex(), f.request)).not.toThrow();
  const changed = tx.clone();
  changed.outs[0].value -= 1n;
  expect(() => assertStandardHardwareResult(changed.toHex(), f.request)).toThrow('changed');
});
it('rejects a generic Native SegWit account before enabling Keystone mode', () => {
  const { cold } = fixture();
  const watch = new WatchOnlyWallet();
  watch.setSecret('[445a39f0/84h/0h/0h]' + cold.getXpub()).init();
  expect(() => watch.setHardwareSigningMode('standard')).toThrow('requires Native SegWit');
  expect(watch.getHardwareSigningMode()).toBe('unified');
});

it('retains Unified default and refuses unverified standard requests', () => {
  const f = fixture();
  expect(f.watch.getHardwareSigningMode()).toBe('unified');
  expect(f.watch.createTransaction(f.coins, f.targets, 1, f.change).psbt.data.inputs[0].sighashType).toBe(0x21);
  f.watch.setHardwareSigningMode('standard');
  expect(() => f.watch.createTransaction(f.coins, f.targets, 1, f.change)).toThrow('Protection unverified');
});
it('allows slow hardware review but invalidates signatures on a mode change', async () => {
  const f = await ready();
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now + 300001);
  expect(() => f.watch.combinePsbt(f.request, f.signed)).not.toThrow();
  expect(() => f.watch.createTransaction(f.coins, f.targets, 1, f.change)).toThrow('Protection unverified');
  jest.restoreAllMocks();
  f.watch.setHardwareSigningMode('unified');
  f.watch.setHardwareSigningMode('standard');
  expect(() => f.watch.combinePsbt(f.request, f.signed)).toThrow('current reviewed');
});
it('does not persist proof permission across wallet reload', async () => {
  const f = await ready();
  f.watch.prepareForSerialization();
  const restored = WatchOnlyWallet.fromJson(JSON.stringify(f.watch)) as unknown as WatchOnlyWallet;
  restored.init();
  expect(restored.getHardwareSigningMode()).toBe('standard');
  expect(() => restored.combinePsbt(f.request, f.signed)).toThrow('current reviewed');
});
it('refuses a changed transaction at the broadcast boundary', async () => {
  const f = await ready();
  const tx = f.watch.combinePsbt(f.request, f.signed);
  const broadcast = jest.spyOn(BlueElectrum, 'broadcastStandardHardware').mockResolvedValue(tx.getId());
  await expect(f.watch.broadcastTx('00')).rejects.toThrow('verified signing request');
  expect(broadcast).not.toHaveBeenCalled();
  await expect(f.watch.broadcastTx(tx.toHex())).resolves.toBe(true);
  await expect(f.watch.broadcastTx(tx.toHex())).rejects.toThrow('verified signing request');
});
it('transport rejects a reorg or unavailable history before submitting', async () => {
  const f = await ready();
  const tx = f.watch.combinePsbt(f.request, f.signed);
  f.histories[f.receive][0].height = 0;
  await expect(verifyStandardHardwareFunding(f.coins, f.source)).rejects.toThrow('six XBT confirmations');
  await expect(BlueElectrum.broadcastStandardHardware(tx.toHex(), f.request, () => {})).rejects.toThrow('Electrum client is not connected');
});

it('rejects a valid signature with a changed sighash and clears broadcast authorization', async () => {
  const f = await ready();
  const tx = f.watch.combinePsbt(f.request, f.signed);
  const wrong = f.signed.clone();
  wrong.data.inputs[0].partialSig![0].signature[wrong.data.inputs[0].partialSig![0].signature.length - 1] = 0x81;
  expect(() => f.watch.combinePsbt(f.request, wrong)).toThrow();
  await expect(f.watch.broadcastTx(tx.toHex())).rejects.toThrow('verified signing request');
});
it('ignores late proof results after the wallet or signing mode changes', async () => {
  const f = fixture();
  f.watch.setHardwareSigningMode('standard');
  let resume!: () => void;
  jest.spyOn(BlueElectrum, 'multiGetTransactionByTxid').mockImplementation(async (ids: any) => {
    await new Promise<void>(resolve => {
      resume = resolve;
    });
    return f.source.raw(ids) as any;
  });
  jest.spyOn(BlueElectrum, 'multiGetHistoryByAddress').mockImplementation(f.source.history as any);
  jest.spyOn(BlueElectrum, 'getReportedBlockTip').mockImplementation(f.source.tip);
  const pending = expect(f.watch.prepareStandardHardwareSigning(f.coins)).rejects.toThrow('Signing mode changed');
  f.watch.setHardwareSigningMode('unified');
  resume();
  await pending;
  expect(BlueElectrum.multiGetTransactionByTxid).toHaveBeenCalledTimes(1);
});

it('keeps the default host build closed to standard signing', () => {
  const production = jest.requireActual('../../class/xbt/standard-hardware');
  expect(production.STANDARD_HARDWARE_RELEASE_ENABLED).toBe(false);
  expect(() => production.assertStandardHardwareReleased()).toThrow(production.STANDARD_HARDWARE_UNAVAILABLE_MESSAGE);
});

it('cannot treat a Unified witness as proof of a chain-exclusive txid', () => {
  const f = fixture();
  const standard = new bitcoin.Psbt();
  standard.addInput({ hash: f.ancestor.getId(), index: 0, witnessUtxo: f.ancestor.outs[0], sighashType: 1 });
  standard.addOutput({ address: f.receive, value: 199000n });
  standard.signInput(0, f.key);
  standard.finalizeAllInputs();
  const tx = standard.extractTransaction();
  expect(tx.getId()).toBe(f.parent.getId());
  expect(tx.toHex()).not.toBe(f.parent.toHex());
});

it('requires a separation verifier even after Unified funding checks pass', async () => {
  const f = fixture();
  await expect(verifyStandardHardwareFunding(f.coins, { ...f.source, separation: undefined })).rejects.toThrow('separation verifier');
  await expect(
    verifyStandardHardwareFunding(f.coins, {
      ...f.source,
      separation: async () => {
        throw new Error('conflict not confirmed');
      },
    }),
  ).rejects.toThrow('conflict not confirmed');
});

async function threeInputRequest() {
  const fixtures = [1, 2, 3].map((tag, index) => fixture(tag, index));
  const { watch, cold, change } = fixtures[0];
  const raws = Object.assign({}, ...fixtures.map((f) => f.raws));
  const coins = fixtures.flatMap((f) => f.coins);
  const histories = Object.assign({}, ...fixtures.map(f => f.histories));
  jest
    .spyOn(BlueElectrum, 'multiGetTransactionByTxid')
    .mockImplementation(async (ids) =>
      Object.fromEntries(ids.map((id) => [id, raws[id]])),
    );
  jest
    .spyOn(BlueElectrum, 'multiGetHistoryByAddress')
    .mockResolvedValue(histories);
  jest.spyOn(BlueElectrum, 'getReportedBlockTip').mockResolvedValue(1000009);
  jest
    .spyOn(watch._hdWalletInstance!, 'getTransactions')
    .mockReturnValue(
      fixtures.map((f) => ({
        txid: f.parent.getId(),
        rawHex: f.parent.toHex(),
        confirmations: 10,
      })) as any,
    );
  watch.setHardwareSigningMode('standard');
  const recipient = cold._getExternalAddressByIndex(1);
  const { psbt } = await watch.createStandardHardwareTransaction(
    coins,
    [{ address: recipient, value: 450000 }],
    1,
    change,
  );
  return { watch, cold, change, fixtures, psbt };
}

it('reviews three full parents and identifies change in a standard hardware Send request', async () => {
  const { watch, cold, change, fixtures, psbt } = await threeInputRequest();
  expect(psbt.txInputs).toHaveLength(3);
  psbt.data.inputs.forEach((input, index) => {
    const parent = bitcoin.Transaction.fromBuffer(input.nonWitnessUtxo!);
    expect(parent.getHash()).toEqual(psbt.txInputs[index].hash);
  });
  const changeIndex = psbt.txOutputs.findIndex(
    (output) => output.address === change,
  );
  expect(changeIndex).toBeGreaterThanOrEqual(0);
  expect(psbt.data.outputs[changeIndex].bip32Derivation?.[0].path).toMatch(
    /\/1\/0$/,
  );
  const returned = bitcoin.Psbt.fromBase64(psbt.toBase64());
  for (const { key } of fixtures) returned.signAllInputs(key);
  const tx = watch.combinePsbt(psbt, returned);
  expect(tx.ins.every((input) => input.witness.length === 2)).toBe(true);
  expect(() => assertStandardHardwareResult(tx.toHex(), psbt)).not.toThrow();
  expect(bitcoin.address.fromOutputScript(tx.outs[changeIndex].script)).toBe(change);
  const redirected = tx.clone();
  redirected.outs[changeIndex].script = bitcoin.address.toOutputScript(cold._getExternalAddressByIndex(9));
  expect(() => assertStandardHardwareResult(redirected.toHex(), psbt)).toThrow('changed');
  const swappedKeys = tx.clone();
  swappedKeys.ins[0].witness = tx.ins[1].witness;
  expect(() => assertStandardHardwareResult(swappedKeys.toHex(), psbt)).toThrow();
  tx.outs[changeIndex].value -= 1n;
  expect(() => assertStandardHardwareResult(tx.toHex(), psbt)).toThrow(
    'changed',
  );
});

it('accepts a three-input return stripped of non-witness data and rejects it once an input is unsigned', async () => {
  const { watch, fixtures, psbt } = await threeInputRequest();
  const returned = bitcoin.Psbt.fromBase64(psbt.toBase64());
  for (const { key } of fixtures) returned.signAllInputs(key);
  const stripped = new bitcoin.Psbt().setVersion(returned.version).setLocktime(returned.locktime);
  returned.txInputs.forEach(outpoint => stripped.addInput(outpoint));
  returned.txOutputs.forEach(({ script, value }) => stripped.addOutput({ script, value }));
  returned.data.inputs.forEach(({ partialSig }, index) => {
    expect(partialSig).toHaveLength(1);
    stripped.updateInput(index, { partialSig });
  });
  const tx = watch.combinePsbt(psbt, bitcoin.Psbt.fromBase64(stripped.toBase64()));
  expect(tx.ins).toHaveLength(3);
  expect(tx.ins.every(input => input.witness.length === 2)).toBe(true);
  expect(() => assertStandardHardwareResult(tx.toHex(), psbt)).not.toThrow();

  const partial = bitcoin.Psbt.fromBase64(psbt.toBase64());
  for (const index of [0, 2]) {
    const parent = bitcoin.Transaction.fromBuffer(psbt.data.inputs[index].nonWitnessUtxo!);
    partial.signInput(index, fixtures.find(f => f.parent.getId() === parent.getId())!.key);
  }
  expect(() => watch.combinePsbt(psbt, partial)).toThrow();
});

it('accepts an already finalized three-input return and rejects a finalized one with a tampered output', async () => {
  const { watch, fixtures, psbt } = await threeInputRequest();
  const returned = bitcoin.Psbt.fromBase64(psbt.toBase64());
  for (const { key } of fixtures) returned.signAllInputs(key);
  returned.finalizeAllInputs();
  expect(returned.data.inputs.every(input => input.finalScriptWitness && !input.partialSig)).toBe(true);
  const tx = watch.combinePsbt(psbt, returned);
  expect(tx.ins.every(input => input.witness.length === 2)).toBe(true);
  expect(() => assertStandardHardwareResult(tx.toHex(), psbt)).not.toThrow();

  const tampered = tx.clone();
  tampered.outs[0].value -= 1n;
  expect(() => assertStandardHardwareResult(tampered.toHex(), psbt)).toThrow(
    'Signed BTC transaction changed the reviewed recipient, amount, inputs, sequence or locktime.',
  );
});

it('rejects a three-input return whose inputs were reordered', async () => {
  const { watch, fixtures, psbt } = await threeInputRequest();
  const signed = bitcoin.Psbt.fromBase64(psbt.toBase64());
  for (const { key } of fixtures) signed.signAllInputs(key);
  const accepted = watch.combinePsbt(psbt, signed);

  const reordered = new bitcoin.Transaction();
  reordered.version = accepted.version;
  reordered.locktime = accepted.locktime;
  const order = [1, 0, 2];
  order.forEach(index => reordered.addInput(accepted.ins[index].hash, accepted.ins[index].index, accepted.ins[index].sequence));
  accepted.outs.forEach(output => reordered.addOutput(output.script, output.value));
  order.forEach((index, position) => {
    reordered.ins[position].witness = accepted.ins[index].witness;
  });
  expect(reordered.toHex()).not.toBe(accepted.toHex());
  expect(() => assertStandardHardwareResult(reordered.toHex(), psbt)).toThrow(
    'Signed BTC transaction changed the reviewed recipient, amount, inputs, sequence or locktime.',
  );
});


it('checks only selected inputs when constructing a standard request', async () => {
  const f = fixture();
  f.watch.setHardwareSigningMode('standard');
  const raw = jest.spyOn(BlueElectrum, 'multiGetTransactionByTxid').mockImplementation(f.source.raw as any);
  jest.spyOn(BlueElectrum, 'multiGetHistoryByAddress').mockImplementation(f.source.history as any);
  jest.spyOn(BlueElectrum, 'getReportedBlockTip').mockImplementation(f.source.tip);
  const extraTx = f.parent.clone();
  extraTx.outs[0].value = 100n;
  const extra = { ...f.coins[0], txid: extraTx.getId(), value: 100, confirmations: 1 };
  jest.spyOn(f.watch._hdWalletInstance!, 'getTransactions').mockReturnValue([
    { txid: f.parent.getId(), rawHex: f.parent.toHex(), confirmations: 10 },
    { txid: extraTx.getId(), rawHex: extraTx.toHex(), confirmations: 1 },
  ] as any);
  const request = await f.watch.createStandardHardwareTransaction([...f.coins, extra], f.targets, 1, f.change);
  expect(request.psbt.txInputs).toHaveLength(1);
  expect(raw.mock.calls.flat(2)).not.toContain(extra.txid);
  expect(request.psbt.data.inputs[0].sighashType).toBe(1);
});

function automaticSendFixture(unsupported: boolean[], mined: boolean[] = []) {
  const coins = unsupported.map((_, index) => fixture(31 + index));
  const { watch, targets, change } = coins[0];
  watch.setHardwareSigningMode('standard');
  const rewards = coins.map((_, i) => (mined[i] ? reward(20 + i) : undefined));
  const parents = coins.map((f, i) => {
    const parent = f.parent.clone();
    if (unsupported[i]) parent.setWitness(0, []);
    if (rewards[i]) parent.ins[0].hash = rewards[i]!.getHash();
    return parent;
  });
  const pool = coins.flatMap((f, i) => f.coins.map(coin => ({ ...coin, txid: parents[i].getId() })));
  watch._hdWalletInstance!._utxo = pool;
  jest.spyOn(watch._hdWalletInstance!, 'getTransactions').mockReturnValue(
    parents.map(p => ({
      txid: p.getId(),
      rawHex: p.toHex(),
      confirmations: 10,
    })) as any,
  );
  const raws = Object.assign(
    {},
    ...coins.map(f => f.raws),
    Object.fromEntries(parents.map(p => [p.getId(), p.toHex()])),
    Object.fromEntries(rewards.flatMap(r => (r ? [[r.getId(), r.toHex()]] : []))),
  );
  const raw = jest
    .spyOn(BlueElectrum, 'multiGetTransactionByTxid')
    .mockImplementation((async (ids: string[]) => Object.fromEntries(ids.map(id => [id, raws[id]]))) as any);
  jest.spyOn(BlueElectrum, 'multiGetHistoryByAddress').mockResolvedValue({
    [coins[0].receive]: parents.map(p => ({
      tx_hash: p.getId(),
      height: 1000000,
      address: coins[0].receive,
    })),
  });
  jest.spyOn(BlueElectrum, 'getReportedBlockTip').mockResolvedValue(1000009);
  const retry = {
    isActive: jest.fn(() => true),
    reviewFee: jest.fn(async (_fee: number) => true),
  };
  const send = () => watch.createStandardHardwareSend(undefined, targets, 1, change, undefined, retry);
  return { watch, targets, change, send, pool, retry, raw, parents };
}

it('automatically selects the verified alternate and reviews its exact fee before exporting the QR request', async () => {
  const f = automaticSendFixture([true, false, false]);
  const { psbt, fee } = await f.send();
  expect(psbt.txInputs).toHaveLength(1);
  expect(psbt.txInputs[0].hash).toEqual(f.parents[1].getHash());
  expect(psbt.txOutputs).toContainEqual(
    expect.objectContaining({
      address: f.targets[0].address,
      value: BigInt(f.targets[0].value),
    }),
  );
  const exactFee = Number(psbt.data.inputs[0].witnessUtxo!.value - psbt.txOutputs.reduce((sum, o) => sum + o.value, 0n));
  expect(fee).toBe(exactFee);
  expect(f.retry.reviewFee).toHaveBeenCalledWith(exactFee);
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[2].txid);
});

it.each(['NEGATIVE_PROOF', 'INVALID_PROOF'] as const)('reselects a fully verified alternate for a candidate-local %s', async reason => {
  const f = automaticSendFixture([true, false, false], [true]);
  const exclusive = jest.mocked(verifyPublicExclusiveSeparation);
  exclusive.mockClear().mockRejectedValueOnce(new SeparationEvidenceError(reason));
  const { psbt, fee } = await f.send();
  expect(exclusive).toHaveBeenCalledTimes(1);
  expect(psbt.txInputs[0].hash).toEqual(f.parents[1].getHash());
  expect(f.retry.reviewFee).toHaveBeenCalledWith(fee);
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[2].txid);
});

it('preserves a negative proof reason for explicit selection and never exports that coin', async () => {
  const f = automaticSendFixture([true, false], [true]);
  jest.mocked(verifyPublicExclusiveSeparation).mockRejectedValueOnce(new SeparationEvidenceError('NEGATIVE_PROOF'));
  await expect(f.watch.createStandardHardwareSend([f.pool[0]], f.targets, 1, f.change, undefined, f.retry)).rejects.toMatchObject({
    reason: 'NEGATIVE_PROOF',
  });
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[1].txid);
  expect(f.retry.reviewFee).not.toHaveBeenCalled();
});

it('preserves the second negative proof and does not select a third coin', async () => {
  const f = automaticSendFixture([true, true, false], [true, true]);
  const exclusive = jest.mocked(verifyPublicExclusiveSeparation);
  exclusive
    .mockClear()
    .mockRejectedValueOnce(new SeparationEvidenceError('NEGATIVE_PROOF'))
    .mockRejectedValueOnce(new SeparationEvidenceError('NEGATIVE_PROOF'));
  await expect(f.send()).rejects.toThrow('NEGATIVE_PROOF');
  expect(exclusive).toHaveBeenCalledTimes(2);
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[2].txid);
  expect(f.retry.reviewFee).not.toHaveBeenCalled();
});

it('does not change coin selection when the explorer tip is stale', async () => {
  const f = automaticSendFixture([true, false], [true]);
  const exclusive = jest.mocked(verifyPublicExclusiveSeparation);
  exclusive.mockClear().mockRejectedValueOnce(new SeparationEvidenceError('STALE'));
  await expect(f.send()).rejects.toMatchObject({ reason: 'STALE' });
  expect(exclusive).toHaveBeenCalledTimes(1);
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[1].txid);
  expect(f.retry.reviewFee).not.toHaveBeenCalled();
});

it('uses the explicit Coin Control pool once and preserves Send Max', async () => {
  const f = automaticSendFixture([true, false]);
  await expect(f.watch.createStandardHardwareSend([f.pool[0]], f.targets, 1, f.change, undefined, f.retry)).rejects.toThrow(
    'unsupported funding signatures',
  );
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[1].txid);
  await expect(
    f.watch.createStandardHardwareSend(null, [{ address: f.targets[0].address }], 1, f.change, undefined, f.retry),
  ).rejects.toThrow('unsupported funding signatures');
  expect(f.retry.reviewFee).not.toHaveBeenCalled();
});

it('explains when the original verification used up the retry window', async () => {
  jest.useFakeTimers();
  try {
    const f = automaticSendFixture([true, false]);
    const original = f.raw.getMockImplementation()!;
    f.raw.mockImplementationOnce(async (...args) => {
      jest.advanceTimersByTime(45_001);
      return original(...args);
    });
    await expect(f.send()).rejects.toThrow('time limit before another coin selection');
    expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[1].txid);
    expect(f.retry.reviewFee).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('does not reintroduce a frozen alternate', async () => {
  const f = automaticSendFixture([true, false]);
  f.watch.setUTXOMetadata(f.pool[1].txid, 0, { frozen: true });
  await expect(f.send()).rejects.toThrow('no other unfrozen coins');
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[1].txid);
  expect(f.retry.reviewFee).not.toHaveBeenCalled();
});

it('refuses a coin frozen while the rebuilt fee is being reviewed', async () => {
  const f = automaticSendFixture([true, false]);
  f.retry.reviewFee.mockImplementationOnce(async () => {
    f.watch.setUTXOMetadata(f.pool[1].txid, f.pool[1].vout, { frozen: true });
    return true;
  });
  await expect(f.send()).rejects.toThrow('frozen');
  expect(() => f.watch.createTransaction([f.pool[1]], f.targets, 1, f.change)).toThrow('Protection unverified');
});

it('stops at one alternative and never queries a third coin', async () => {
  const f = automaticSendFixture([true, true, false]);
  await expect(f.send()).rejects.toThrow('both coin selections contained unsupported funding signatures');
  expect(f.raw.mock.calls.flat(2)).toContain(f.pool[1].txid);
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[2].txid);
  expect(f.retry.reviewFee).not.toHaveBeenCalled();
});

it('does not try an alternate after the user leaves the Send screen', async () => {
  const f = automaticSendFixture([true, false]);
  const original = f.raw.getMockImplementation()!;
  f.raw.mockImplementationOnce(async (...args) => {
    f.retry.isActive.mockReturnValue(false);
    return original(...args);
  });
  await expect(f.send()).rejects.toThrow('Send request changed');
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[1].txid);
  expect(f.retry.reviewFee).not.toHaveBeenCalled();
});

it('stops on a service failure even if its error text resembles an unsupported signature', async () => {
  const f = automaticSendFixture([false, false]);
  jest
    .mocked(require('../../class/xbt/separation-service').verifyPublicFundingSeparation)
    .mockRejectedValueOnce(new Error('Protection unverified: unsupported funding signatures'));
  await expect(f.send()).rejects.toThrow('unsupported funding signatures');
  expect(f.raw.mock.calls.flat(2)).not.toContain(f.pool[1].txid);
  expect(f.retry.reviewFee).not.toHaveBeenCalled();
});

it('discards an alternate if the user cancels or the signing mode changes during fee review', async () => {
  const f = automaticSendFixture([true, false]);
  f.retry.reviewFee.mockResolvedValueOnce(false);
  await expect(f.send()).rejects.toThrow('cancelled');
  expect(() => f.watch.createTransaction([f.pool[1]], f.targets, 1, f.change)).toThrow('Protection unverified');
  f.retry.reviewFee.mockImplementationOnce(async () => {
    f.watch.setHardwareSigningMode('unified');
    f.watch.setHardwareSigningMode('standard');
    return true;
  });
  await expect(f.send()).rejects.toThrow('changed');
  expect(() => f.watch.createTransaction([f.pool[1]], f.targets, 1, f.change)).toThrow('Protection unverified');
});

it('prepares and combines a standard request with the mobile Buffer implementation', async () => {
  const nodeBuffer = global.Buffer;
  const mobileBuffer = require('buffer/').Buffer;
  const species = Object.getOwnPropertyDescriptor(mobileBuffer, Symbol.species);
  Object.defineProperty(mobileBuffer, Symbol.species, { value: Uint8Array, configurable: true });
  try {
    global.Buffer = mobileBuffer;
    const f = await ready();
    expect(f.request.data.inputs[0].sighashType).toBe(1);
    const tx = f.watch.combinePsbt(f.request, f.signed);
    expect(tx.ins[0].witness[0].at(-1)).toBe(1);
  } finally {
    global.Buffer = nodeBuffer;
    if (species) Object.defineProperty(mobileBuffer, Symbol.species, species);
    else delete mobileBuffer[Symbol.species];
  }
});

it('signs a previously blocked selection only for the reviewed opt-out send', async () => {
  const f = automaticSendFixture([true]);
  const { psbt } = await f.watch.createStandardHardwareSend(f.pool, f.targets, 1, f.change, undefined, {
    ...f.retry,
    skipReplayCheck: true,
  });
  expect(f.watch.replayCheckSkippedFor(psbt)).toBe(true);
  const returned = psbt.clone();
  returned.signInput(0, fixture(31).key);
  const tx = f.watch.combinePsbt(psbt, returned);
  const broadcast = jest.spyOn(BlueElectrum, 'broadcastStandardHardware').mockResolvedValue(tx.getId());
  await expect(f.watch.broadcastTx(tx.toHex())).resolves.toBe(true);
  expect(broadcast).toHaveBeenCalledWith(tx.toHex(), expect.anything(), expect.any(Function), true, f.watch);
  await expect(f.watch.createStandardHardwareSend(f.pool, f.targets, 1, f.change)).rejects.toThrow('unsupported funding signatures');
  expect(f.watch.replayCheckSkippedFor(psbt)).toBe(false);
});

it.each([
  { height: 1000008, reason: '2 of the six XBT confirmations' },
  { height: 0, reason: '0 of the six XBT confirmations' },
  { height: 961639, reason: 'predates XBT activation' },
  { height: 1000010, reason: 'could not confirm the selected coin' },
])('explains the XBT funding condition for an explicit one-send exception at height $height', async ({ height, reason }) => {
  const f = fixture();
  f.histories[f.receive][0].height = height;
  const separation = jest.fn();
  await expect(verifyStandardHardwareFunding(f.coins, { ...f.source, separation }, true)).rejects.toThrow(reason);
  expect(separation).not.toHaveBeenCalled();
});

it('still rejects mismatched selected amounts when the replay check is skipped', async () => {
  const f = fixture();
  await expect(verifyStandardHardwareFunding([{ ...f.coins[0], value: 1 }], f.source, true)).rejects.toThrow('funding output mismatch');
});
