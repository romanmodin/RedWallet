import { NativeModules } from 'react-native';
import { Transaction, crypto } from 'bitcoinjs-lib';
import { fixture } from '../helpers/mined-ancestry-fixture';
import { verifyPublicExclusiveSeparation } from '../../class/xbt/separation-service';

// Exercise the actual mobile JS adapter and proof service together with a fully
// offline, synthetic native bridge. No real wallet, transaction, or broadcast.
jest.mock('../../class/xbt/separation-http', () => jest.requireActual('../../class/xbt/separation-http.native'));

const originalNative = NativeModules.RedWalletSeparationHTTP;
const originalFetch = global.fetch;
afterEach(() => {
  NativeModules.RedWalletSeparationHTTP = originalNative;
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

function offlineEvidence() {
  const f = fixture();
  const height = f.anchor.height;
  const serverTime = 2_000_000_000;
  const tipHeight = height + 200;
  const tipHeader = Buffer.alloc(80, 5);
  tipHeader.writeUInt32LE(serverTime - 600, 68);
  const tipHash = Buffer.from(crypto.hash256(tipHeader)).reverse().toString('hex');
  const path = [...f.path];
  let parent = f.spend;
  // Synthetic multi-hop input history, including a many-input ancestor.
  for (let i = 0; i < 3; i++) {
    const next = new Transaction();
    next.addInput(parent.getHash(), 0);
    if (i === 0) for (let j = 1; j < 8; j++) next.addInput(Buffer.alloc(32, j + 10), 0);
    next.addOutput(Buffer.from([0x51]), 89000n - BigInt(i));
    path.unshift(next.toHex());
    parent = next;
  }
  const block = '/block/' + f.anchor.blockHash;
  const routes = new Map<string, string>([
    ['/block-height/961640', '00000000000000000001d82da6ecccf08e07afa383f9212b0e1b95cc72430c00'],
    ['/blocks/tip/height', String(tipHeight)],
    ['/block-height/' + tipHeight, tipHash],
    ['/block/' + tipHash + '/header', tipHeader.toString('hex')],
    ['/block-height/' + height, f.anchor.blockHash],
    [block + '/txid/0', f.canonical.getId()],
    [block + '/header', f.proof.header],
    [block, JSON.stringify({ id: f.anchor.blockHash, height, tx_count: f.anchor.txCount })],
    ['/tx/' + f.canonical.getId() + '/hex', f.proof.rawTransaction],
    ['/tx/' + f.canonical.getId() + '/merkle-proof', JSON.stringify({ block_height: height, pos: 0, merkle: f.proof.merkle })],
  ]);
  const get = jest.fn(async (_id: string, url: string, _limit: number) => {
    const body = routes.get(new URL(url).pathname.slice(4));
    if (!body) throw new Error('Unexpected synthetic evidence request');
    return { status: 200, url, body, serverTime };
  });
  NativeModules.RedWalletSeparationHTTP = { get, cancel: jest.fn() };
  global.fetch = jest.fn(async () => {
    throw new Error('Unexpected non-native fetch');
  });
  return { get, verify: () => verifyPublicExclusiveSeparation({ txid: parent.getId(), vout: 0 }, path, height, () => {}) };
}

test('complete valid multi-hop evidence succeeds through the mobile adapter with both sources', async () => {
  const f = offlineEvidence();
  await expect(f.verify()).resolves.toBeUndefined();
  const hosts = new Set(f.get.mock.calls.map(([, url]) => new URL(url).hostname));
  expect(hosts).toEqual(new Set(['blockstream.info', 'mempool.space']));
  expect(global.fetch).not.toHaveBeenCalled();
});

test('a local request refusal remains fail-closed and identifiable through the proof service', async () => {
  const f = offlineEvidence();
  f.get.mockRejectedValueOnce({ code: 'proof_http_invalid_request', message: 'private local detail' });
  await expect(f.verify()).rejects.toMatchObject({ reason: 'INVALID_PROOF', stage: 'NATIVE_REQUEST' });
  expect(global.fetch).not.toHaveBeenCalled();
});
