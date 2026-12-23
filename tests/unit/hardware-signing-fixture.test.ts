import BIP32Factory from 'bip32';
import bs58check from 'bs58check';
import * as bitcoin from 'bitcoinjs-lib';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync, existsSync } from 'fs';
import os from 'os';
import path from 'path';
import ecc from '../../blue_modules/noble_ecc';
import { parseSignedScan } from '../../class/hardware/signed-scan';
import { assertStandardHardwareResult, STANDARD_HARDWARE_RELEASE_ENABLED } from '../../class/xbt/standard-hardware';
import {
  createHardwareSigningFixture,
  parsePublicAccount,
  verifyHardwareSigningFixture,
} from '../../scripts/diagnostics/hardware-signing-fixture';

const master = BIP32Factory(ecc).fromSeed(Buffer.alloc(32, 1)); // public disposable test vector only
const accountPath = "m/84'/0'/0'";
const node = master.derivePath(accountPath);
const account = {
  fingerprint: Buffer.from(master.fingerprint).toString('hex'),
  accountPath,
  xpub: node.neutered().toBase58(),
};
const key = node.derive(0).derive(0);
const signed = () => createHardwareSigningFixture(account).request.signInput(0, key);
const bytes = (text: string) => Buffer.from(text, 'utf8');

test('fixture preserves public origins, complete parent, change and exact fixed amounts; parent has duplicate inputs', () => {
  const { request, funding, review } = createHardwareSigningFixture(account);
  expect(funding.ins).toHaveLength(2);
  expect(funding.ins[0].hash).toEqual(funding.ins[1].hash);
  expect(funding.ins[0].index).toBe(funding.ins[1].index);
  expect(request.data.inputs[0].nonWitnessUtxo).toEqual(funding.toBuffer());
  expect(request.data.inputs[0].bip32Derivation![0].path).toBe(accountPath + '/0/0');
  expect(request.data.outputs[1].bip32Derivation![0].path).toBe(accountPath + '/1/0');
  expect(Buffer.from(request.data.inputs[0].bip32Derivation![0].masterFingerprint).toString('hex')).toBe(account.fingerprint);
  expect(request.txOutputs.map(o => o.value)).toEqual([40000n, 59000n]);
  expect(review).toMatchObject({
    testOnly: true,
    paymentQualified: false,
    feeSat: '1000',
    fundingInvalidReason: 'duplicate-inputs',
  });
  expect(JSON.stringify(review)).not.toContain(account.xpub);
});

test('accepts equivalent mainnet zpub and h notation, validating checksum/depth/index', () => {
  const payload = Buffer.from(bs58check.decode(account.xpub));
  payload.writeUInt32BE(0x04b24746, 0);
  expect(
    parsePublicAccount({
      ...account,
      xpub: bs58check.encode(payload),
      accountPath: 'm/84h/0h/0h',
    }),
  ).toEqual(account);
});

test.each([
  null,
  [],
  { ...account, seed: 'never accepted' },
  { ...account, xpub: node.toBase58() },
  { ...account, xpub: master.neutered().toBase58() },
  { ...account, accountPath: "m/84'/0'/1'" },
  { ...account, accountPath: "m/84'/1'/0'" },
  { ...account, accountPath: "m/86'/0'/0'" },
  { ...account, accountPath: "m/84'/0'/00'" },
  { ...account, accountPath: "m/84'/0'/2147483648'" },
  { ...account, fingerprint: '123' },
  { ...account, fingerprint: 12345678 },
  { ...account, xpub: account.xpub.slice(0, -4) + '1111' },
])('rejects private material, wrong network/account and malformed public account %#', value => {
  expect(() => createHardwareSigningFixture(value)).toThrow();
});

test.each(['binary', 'base64', 'psbt-hex', 'final-psbt', 'raw-hex'])(
  'verifies %s return and agrees with production signature validation',
  format => {
    const p = signed();
    let returned: Uint8Array;
    if (format === 'binary') returned = p.toBuffer();
    else if (format === 'base64') returned = bytes(p.toBase64());
    else if (format === 'psbt-hex') returned = bytes(p.toHex());
    else {
      p.finalizeAllInputs();
      returned = format === 'final-psbt' ? p.toBuffer() : bytes(p.extractTransaction().toHex());
    }
    const receipt = verifyHardwareSigningFixture(account, returned);
    expect(receipt).toMatchObject({
      status: 'offline-fixture-signature-verified',
      testOnly: true,
      paymentQualified: false,
    });
    const tx = signed().finalizeAllInputs().extractTransaction();
    expect(assertStandardHardwareResult(tx.toHex(), createHardwareSigningFixture(account).request).getId()).toBe(tx.getId());
  },
);

test.each(['amount', 'destination', 'sequence', 'locktime', 'prevout'])(
  'rejects a changed reviewed %s even with a valid signature on changed body',
  field => {
    const original = createHardwareSigningFixture(account).request;
    const tx = bitcoin.Transaction.fromBuffer(original.data.globalMap.unsignedTx.toBuffer());
    if (field === 'amount') tx.outs[0].value--;
    if (field === 'destination')
      tx.outs[0].script = bitcoin.payments.p2wpkh({
        pubkey: node.derive(0).derive(2).publicKey,
      }).output!;
    if (field === 'sequence') tx.ins[0].sequence--;
    if (field === 'locktime') tx.locktime++;
    if (field === 'prevout') tx.ins[0].index++;
    const digest = tx.hashForWitnessV0(0, bitcoin.payments.p2pkh({ pubkey: key.publicKey }).output!, 100000n, 1);
    tx.setWitness(0, [bitcoin.script.signature.encode(key.sign(digest), 1), key.publicKey]);
    expect(() => verifyHardwareSigningFixture(account, bytes(tx.toHex()))).toThrow('changed the fixture');
  },
);

test.each(['corrupted', 'wrong-key', 'wrong-sighash', 'extra-witness', 'scriptSig'])(
  'rejects invalid signature representation: %s',
  kind => {
    const tx = signed().finalizeAllInputs().extractTransaction();
    if (kind === 'corrupted') tx.ins[0].witness[0][10] = (tx.ins[0].witness[0][10] + 1) % 256;
    if (kind === 'wrong-key') tx.ins[0].witness[1] = node.derive(0).derive(1).publicKey;
    if (kind === 'wrong-sighash') tx.ins[0].witness[0][tx.ins[0].witness[0].length - 1] = 0x21;
    if (kind === 'extra-witness') tx.ins[0].witness.push(Buffer.alloc(1));
    if (kind === 'scriptSig') tx.ins[0].script = Buffer.from([0]);
    expect(() => verifyHardwareSigningFixture(account, bytes(tx.toHex()))).toThrow();
  },
);

test.each([Buffer.alloc(0), Buffer.alloc(65537), bytes('not a PSBT'), bytes('00'), bytes('cHNidP8=garbage')])(
  'rejects malformed or excessive return %#',
  value => {
    expect(() => verifyHardwareSigningFixture(account, value)).toThrow();
  },
);
test('rejects unsigned and unrelated account returns', () => {
  expect(() => verifyHardwareSigningFixture(account, createHardwareSigningFixture(account).request.toBuffer())).toThrow();
  const other = {
    ...account,
    xpub: BIP32Factory(ecc).fromSeed(Buffer.alloc(32, 2)).derivePath(accountPath).neutered().toBase58(),
  };
  expect(() => verifyHardwareSigningFixture(other, signed().toBuffer())).toThrow();
});

test('CLI creates only private local files, verifies real signatures, refuses overwrites and writes no receipt on failure', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'redwallet-offline-fixture-'));
  try {
    const cli = path.resolve(__dirname, '../../scripts/diagnostics/hardware-signing-fixture.cjs');
    const accountFile = path.join(dir, 'account.json');
    const out = path.join(dir, 'fixture');
    const signedFile = path.join(dir, 'signed.psbt');
    const receipt = path.join(dir, 'receipt.json');
    writeFileSync(accountFile, JSON.stringify(account));
    const run = (...args: string[]) =>
      execFileSync(process.execPath, [cli, ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    expect(run('generate', accountFile, out)).toContain('invalid-funding');
    expect(statSync(out).mode % 0o1000).toBe(0o700);
    const unsignedFile = path.join(out, 'OFFLINE-TEST-NEVER-BROADCAST.psbt');
    expect(statSync(unsignedFile).mode % 0o1000).toBe(0o600);
    expect(readFileSync(unsignedFile)).toEqual(Buffer.from(createHardwareSigningFixture(account).request.toBuffer()));
    expect(() => run('generate', accountFile, out)).toThrow();
    writeFileSync(signedFile, createHardwareSigningFixture(account).request.toBuffer());
    expect(() => run('verify', accountFile, signedFile, receipt)).toThrow();
    expect(existsSync(receipt)).toBe(false);
    writeFileSync(signedFile, signed().toBuffer());
    expect(run('verify', accountFile, signedFile, receipt)).toContain('signature verified');
    expect(JSON.parse(readFileSync(receipt, 'utf8')).paymentQualified).toBe(false);
    const saved = readFileSync(receipt);
    expect(() => run('verify', accountFile, signedFile, receipt)).toThrow();
    expect(readFileSync(receipt)).toEqual(saved);
    writeFileSync(accountFile, JSON.stringify({ ...account, seed: 'DO-NOT-PRINT-THIS' }));
    try {
      run('generate', accountFile, path.join(dir, 'bad'));
      throw new Error('unexpected success');
    } catch (error: any) {
      expect(String(error.stderr)).not.toContain('DO-NOT-PRINT-THIS');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test.each(['binary', 'base64', 'psbt-hex', 'final-psbt', 'raw-hex'])(
  'verifies %s with mobile Buffer views and still rejects unsigned or changed returns',
  format => {
    const nodeBuffer = global.Buffer;
    const mobileBuffer = require('buffer/').Buffer;
    const species = Object.getOwnPropertyDescriptor(mobileBuffer, Symbol.species);
    Object.defineProperty(mobileBuffer, Symbol.species, { value: Uint8Array, configurable: true });
    try {
      global.Buffer = mobileBuffer;
      expect(mobileBuffer.from([1]).subarray(0, 1).equals).toBeUndefined();
      const fixture = createHardwareSigningFixture(account);
      expect(fixture.review.unsignedPsbtSha256).toBe('353608da4a5c8b715ab49b8fb72f91446f42d72015be4d8aff222674807ad356');
      expect(bitcoin.Psbt.fromHex(fixture.request.toHex()).toHex()).toBe(fixture.request.toHex());
      const p = signed();
      let returned: Uint8Array;
      if (format === 'binary') returned = p.toBuffer();
      else if (format === 'base64') returned = bytes(p.toBase64());
      else if (format === 'psbt-hex') returned = bytes(p.toHex());
      else {
        p.finalizeAllInputs();
        returned = format === 'final-psbt' ? p.toBuffer() : bytes(p.extractTransaction().toHex());
      }
      expect(verifyHardwareSigningFixture(account, returned).status).toBe('offline-fixture-signature-verified');
      expect(() => verifyHardwareSigningFixture(account, fixture.request.toBuffer())).toThrow();
      const changed = signed().finalizeAllInputs().extractTransaction();
      changed.outs[0].value--;
      expect(() => verifyHardwareSigningFixture(account, bytes(changed.toHex()))).toThrow('changed the fixture');
    } finally {
      global.Buffer = nodeBuffer;
      if (species) Object.defineProperty(mobileBuffer, Symbol.species, species);
      else delete mobileBuffer[Symbol.species];
    }
  },
);

describe('phone check with the standard Send signature path', () => {
  const build = () => createHardwareSigningFixture(account, 'send');
  const signedRequest = () => {
    const { request } = build();
    request.txInputs.forEach((_, index) => request.signInput(index, node.derive(0).derive(index)));
    return request;
  };
  const verify = (text: string) => verifyHardwareSigningFixture(account, bytes(text), 'send');

  test('all three distinct reviewed outpoints use full consensus-invalid parents and independent public derivations', () => {
    const { request, parents, review } = build();
    expect(STANDARD_HARDWARE_RELEASE_ENABLED).toBe(false);
    expect(new Set(parents.map(parent => parent.getId())).size).toBe(3);
    expect(request.txOutputs.map(output => output.value)).toEqual([40000n, 59000n]);
    expect(review).toMatchObject({ inputCount: 3, inputSat: '100000', feeSat: '1000', paymentQualified: false });
    parents.forEach((parent, index) => {
      expect(parent.ins).toHaveLength(2);
      expect(parent.ins[0]).toEqual(parent.ins[1]);
      expect(request.txInputs[index].hash).toEqual(parent.getHash());
      expect(request.data.inputs[index].nonWitnessUtxo).toEqual(parent.toBuffer());
      expect(request.data.inputs[index].witnessUtxo).toEqual(parent.outs[0]);
      expect(request.data.inputs[index].bip32Derivation?.[0]).toMatchObject({
        path: accountPath + '/0/' + index,
        pubkey: node.derive(0).derive(index).publicKey,
      });
    });
  });

  test.each(['hex', 'base64', 'mixed finalization', 'finalized'])('verifies every signature on a %s PSBT', format => {
    const p = signedRequest();
    if (format === 'mixed finalization') p.finalizeInput(0);
    if (format === 'finalized') p.finalizeAllInputs();
    const result = verify(format === 'hex' ? p.toHex().toUpperCase() : p.toBase64());
    expect(result).toMatchObject({ verifiedInputs: 3, paymentQualified: false });
  });

  test.each([0, 1, 2])('a missing signature for input %i cannot pass', missing => {
    const { request } = build();
    for (const index of [0, 1, 2]) if (index !== missing) request.signInput(index, node.derive(0).derive(index));
    expect(() => verify(request.toHex())).toThrow();
  });

  test('rejects incomplete QR, an old single-input return, a bare transaction and a bad final witness', () => {
    expect(() => parseSignedScan('  UR:CRYPTO-PSBT/1-3/fragment')).toThrow('Finish scanning');
    expect(() => verify(signed().toBase64())).toThrow('changed the fixture');
    const final = signedRequest().finalizeAllInputs();
    expect(() => verify(final.extractTransaction().toHex())).toThrow('Scan a signed PSBT');
    final.data.inputs[2].finalScriptWitness = final.data.inputs[0].finalScriptWitness;
    expect(() => verify(final.toBase64())).toThrow();
  });
});

test('payment-shaped offline check binds every input to an invalid parent and verifies all test signatures', () => {
  const { request, parents, review } = createHardwareSigningFixture(account, 'payment-like');
  expect(review.paymentQualified).toBe(false);
  expect(review.inputCount).toBe(3);
  expect(request.txInputs.map(input => input.sequence)).toEqual([0x80000000, 0x80000000, 0x80000000]);
  expect(request.txInputs.map(input => input.index)).toEqual([1, 1, 1]);
  expect(request.data.inputs.map(input => input.bip32Derivation![0].path)).toEqual([
    accountPath + '/0/2',
    accountPath + '/1/3',
    accountPath + '/0/4',
  ]);
  parents.forEach((parent, index) => {
    expect(parent.ins[0].hash).toEqual(parent.ins[1].hash);
    expect(parent.ins[0].index).toBe(parent.ins[1].index);
    expect(parent.hasWitnesses()).toBe(true);
    expect(parent.outs).toHaveLength(2);
    expect(request.data.inputs[index].nonWitnessUtxo).toEqual(parent.toBuffer());
    expect(request.data.inputs[index].witnessUtxo).toEqual(parent.outs[1]);
  });
  const signedRequest = request.clone();
  signedRequest.signInput(0, node.derive(0).derive(2));
  expect(() => verifyHardwareSigningFixture(account, signedRequest.toBuffer(), 'payment-like')).toThrow();
  signedRequest.signInput(1, node.derive(1).derive(3));
  signedRequest.signInput(2, node.derive(0).derive(4));
  expect(verifyHardwareSigningFixture(account, signedRequest.toBuffer(), 'payment-like')).toMatchObject({
    testOnly: true,
    paymentQualified: false,
    verifiedInputs: 3,
  });
  expect(() => verifyHardwareSigningFixture(account, signedRequest.toBuffer(), 'send')).toThrow();
  const raw = signedRequest.clone().finalizeAllInputs().extractTransaction();
  expect(() => verifyHardwareSigningFixture(account, bytes(raw.toHex()), 'payment-like')).toThrow();
});
