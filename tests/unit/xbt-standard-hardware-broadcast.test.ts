import { fixture as minedFixture } from '../helpers/mined-ancestry-fixture';
import * as bitcoin from 'bitcoinjs-lib';
import { ECPairFactory } from 'ecpair';
import Realm from 'realm';
import keystoneAccount from '../fixtures/keystone3-btc-crypto-account.json';
import ecc from '../../blue_modules/noble_ecc';
import * as BlueElectrum from '../../blue_modules/BlueElectrum';
import { WatchOnlyWallet } from '../../class/wallets/watch-only-wallet';
import { XbtSegwitBech32Wallet } from '../../class/wallets/xbt-segwit-bech32-wallet';
import { XBT_MAINNET_CHECKPOINT_HEADER } from '../../class/xbt/electrum-checkpoint';
import { signUnifiedP2wpkhInput, finalizeUnifiedP2wpkhInput } from '../../class/xbt/unified-psbt';

jest.mock('react-native-default-preference', () => ({
  __esModule: true,
  default: {
    setName: jest.fn(),
    get: jest.fn(async (key: string) => ({ electrum_host: 'isolated.test', electrum_tcp_port: '', electrum_ssl_port: '50002' })[key]),
    set: jest.fn(),
    clear: jest.fn(),
  },
}));
jest.mock('../../class/xbt/standard-hardware-platform', () => ({
  get STANDARD_HARDWARE_RELEASE_ENABLED() {
    return mockInternalKeystone;
  },
  STANDARD_HARDWARE_ONE_SEND_ENABLED: true,
}));
jest.mock('electrum-client', () => jest.fn().mockImplementation(() => mockClient));

let mockInternalKeystone = true;
let mockClient: ReturnType<typeof clientFor>;
const originalFetch = global.fetch;
const checkpoint = '00000000000000000001d82da6ecccf08e07afa383f9212b0e1b95cc72430c00';
const seed = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

function clientFor(raws: Record<string, string>, history: any[]) {
  return {
    // Single-request mode exercises real production readers without mocking them.
    initElectrum: jest.fn(async () => ['ElectrumPersonalServer', '1.4']),
    blockchainBlock_header: jest.fn(async () => XBT_MAINNET_CHECKPOINT_HEADER),
    blockchainHeaders_subscribe: jest.fn(async () => ({ height: 1000009 })),
    blockchainTransaction_get: jest.fn(async (id: string) => raws[id]),
    blockchainScripthash_getHistory: jest.fn(async () => history),
    blockchainTransaction_broadcast: jest.fn(async (hex: string) => bitcoin.Transaction.fromHex(hex).getId()),
    server_ping: jest.fn(async () => undefined),
    close: jest.fn(),
  };
}

type PublicAccount = 'unenrolled' | 'unified' | 'saved-standard';

async function ready(publicAccount?: PublicAccount) {
  mockInternalKeystone = publicAccount === undefined;
  const cold = new XbtSegwitBech32Wallet();
  cold.setSecret(seed);
  const watch = new WatchOnlyWallet();
  watch.xbt_network = true;
  watch.setSecret('[73c5da0a/84h/0h/0h]' + cold.getXpub()).init();
  if (publicAccount !== 'unenrolled') watch.setUseWithHardwareWalletEnabled(true);
  if (!publicAccount) watch.setHardwareSigningMode('standard');
  if (publicAccount === 'saved-standard') watch.xbt_hardware_signing_mode = 'standard';
  const receive = watch._getExternalAddressByIndex(0);
  const key = ECPairFactory(ecc).fromWIF(cold._getWifForAddress(receive)!);
  const ancestor = new bitcoin.Transaction();
  ancestor.addInput(Buffer.alloc(32, 1), 0);
  ancestor.addOutput(bitcoin.address.toOutputScript(receive), 200000n);
  const funding = new bitcoin.Psbt();
  funding.addInput({ hash: ancestor.getId(), index: 0, witnessUtxo: ancestor.outs[0], sighashType: 0x21 });
  funding.addOutput({ address: receive, value: 199000n });
  signUnifiedP2wpkhInput(funding, 0, key);
  finalizeUnifiedP2wpkhInput(funding, 0, key.publicKey, (pubkey, hash, sig) => ecc.verify(hash, pubkey, sig));
  const parent = funding.extractTransaction();
  // Synthetic inclusion fixture; real chain/consensus is covered by the separate
  // shared-history Core/Knots integration test. No external requests here.
  const conflict = parent.clone();
  conflict.outs[0].value = 198000n;
  const sibling = Buffer.alloc(32, 3);
  const header = Buffer.alloc(80);
  Buffer.from(bitcoin.crypto.hash256(Buffer.concat([sibling, conflict.getHash()]))).copy(header, 36);
  const blockHash = Buffer.from(bitcoin.crypto.hash256(header)).reverse().toString('hex');
  const tipHeader = Buffer.alloc(80, 5);
  tipHeader.writeUInt32LE(2_000_000_000, 68);
  const tipHash = Buffer.from(bitcoin.crypto.hash256(tipHeader)).reverse().toString('hex');
  const raws = { [parent.getId()]: parent.toHex(), [ancestor.getId()]: ancestor.toHex() };
  const history = [{ tx_hash: parent.getId(), height: 1000000 }];
  mockClient = clientFor(raws, history);
  const client = mockClient;
  expect(await BlueElectrum.ensureConnected()).toBe(true);
  const response = async (url: any, options: any) => {
    expect(options.method).toBe('GET');
    let value: string;
    if (url.endsWith('/block-height/961640')) value = checkpoint;
    else if (url.endsWith('/blocks/tip/height')) value = '1000009';
    else if (url.endsWith('/block-height/1000009')) value = tipHash;
    else if (url.endsWith('/block/' + tipHash + '/header')) value = tipHeader.toString('hex');
    else if (url.includes('/outspend/'))
      value = JSON.stringify({
        spent: true,
        txid: conflict.getId(),
        status: { confirmed: true, block_height: 1000000, block_hash: blockHash },
      });
    else if (url.endsWith('/hex')) value = conflict.toHex();
    else if (url.endsWith('/merkle-proof'))
      value = JSON.stringify({
        block_height: 1000000,
        pos: 1,
        merkle: [Buffer.from(sibling).reverse().toString('hex')],
      });
    else if (url.endsWith('/header')) value = header.toString('hex');
    else if (url.endsWith('/block-height/1000000')) value = blockHash;
    else if (url.endsWith('/block/' + blockHash)) value = JSON.stringify({ id: blockHash, height: 1000000, tx_count: 2 });
    else throw new Error('Unexpected proof request');
    return {
      ok: true,
      redirected: false,
      url,
      headers: { get: (name: string) => (name.toLowerCase() === 'date' ? new Date(2_000_000_000_000).toUTCString() : null) },
      text: async () => value,
    } as any;
  };
  global.fetch = publicAccount
    ? jest.fn(async () => {
        throw new Error('An independent chain tip is offline');
      })
    : jest.fn(response);
  jest
    .spyOn(watch._hdWalletInstance!, 'getTransactions')
    .mockReturnValue([{ txid: parent.getId(), rawHex: parent.toHex(), confirmations: 10 } as any]);
  const coins = [{ txid: parent.getId(), vout: 0, value: 199000, address: receive, confirmations: 10 }];
  const targets = [{ address: cold._getExternalAddressByIndex(1), value: 50000 }];
  const change = watch._getInternalAddressByIndex(0);
  const result = publicAccount
    ? await watch.createStandardHardwareSend(coins, targets, 2, change, undefined, {
        skipReplayCheck: true,
        isActive: () => true,
        reviewFee: async () => true,
      })
    : await watch.createStandardHardwareTransaction(coins, targets, 2, change);
  const request = result.psbt;
  const signed = request.clone();
  signed.signInput(0, key);
  const hex = watch.combinePsbt(request, signed).toHex();
  return { watch, request, hex, history, raws, client, response, parentId: parent.getId(), coins, targets, change };
}

beforeEach(async () => {
  BlueElectrum.forceDisconnect();
  await BlueElectrum.setDisabled(false);
  (Realm as any).__mockRealmHelpers.reset();
});
afterEach(() => {
  global.fetch = originalFetch;
  BlueElectrum.forceDisconnect();
  jest.restoreAllMocks();
});

it('rechecks live evidence after slow signing and sends only the reviewed bytes once', async () => {
  const f = await ready();
  const historyReads = f.client.blockchainScripthash_getHistory.mock.calls.length;
  const proofReads = (global.fetch as jest.Mock).mock.calls.length;
  const later = Date.now() + 600000;
  jest.spyOn(Date, 'now').mockReturnValue(later);
  await expect(f.watch.broadcastTx(f.hex)).resolves.toBe(true);
  expect(f.client.blockchainScripthash_getHistory.mock.calls.length).toBeGreaterThan(historyReads);
  expect((global.fetch as jest.Mock).mock.calls.length).toBeGreaterThan(proofReads);
  expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledTimes(1);
  expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledWith(f.hex);
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('verified signing request');
  expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledTimes(1);
});

it('blocks broadcast if the providers disagree on the tip hash after signing', async () => {
  const f = await ready();
  (global.fetch as jest.Mock).mockImplementation(async (url: string, options: any) => {
    const response = await f.response(url, options);
    if (url.includes('mempool.space') && url.endsWith('/block-height/1000009')) response.text = async () => '11'.repeat(32);
    return response;
  });
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow();
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it('blocks a changed XBT confirmation state at the actual broadcast boundary', async () => {
  const f = await ready();
  f.history[0].height = 0;
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('six XBT confirmations');
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it('does not fall back to the cached XBT tip when its fresh request fails', async () => {
  const f = await ready();
  f.client.blockchainHeaders_subscribe.mockRejectedValue(new Error('tip unavailable'));
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('tip unavailable');
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it('blocks a provider outage after the signature has already been accepted', async () => {
  const f = await ready();
  global.fetch = jest.fn(async () => {
    throw new Error('proof offline');
  });
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('TRANSPORT');
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it('stops when the signer is disabled while proof requests are in flight', async () => {
  const f = await ready();
  (global.fetch as jest.Mock).mockImplementationOnce(async (url, options) => {
    f.watch.setUseWithHardwareWalletEnabled(false);
    return f.response(url, options);
  });
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('Signing request changed');
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it('does not switch to a replacement Electrum connection during proof collection', async () => {
  const f = await ready();
  let replacement: ReturnType<typeof clientFor> | undefined;
  let reconnect: Promise<boolean> | undefined;
  (global.fetch as jest.Mock).mockImplementationOnce(async (url, options) => {
    BlueElectrum.forceDisconnect();
    replacement = clientFor(f.raws, f.history);
    mockClient = replacement;
    reconnect = BlueElectrum.ensureConnected();
    await reconnect;
    return f.response(url, options);
  });
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('connection changed');
  await reconnect;
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
  expect(replacement!.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it('refuses altered bytes before collecting fresh evidence or submitting them', async () => {
  const f = await ready();
  const changed = bitcoin.Transaction.fromHex(f.hex);
  changed.outs[0].value += 1n;
  const requests = (global.fetch as jest.Mock).mock.calls.length;
  await expect(f.watch.broadcastTx(changed.toHex())).rejects.toThrow('verified signing request');
  expect((global.fetch as jest.Mock).mock.calls.length).toBe(requests);
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it('treats an unexpected transaction ID as a failed submission', async () => {
  const f = await ready();
  f.client.blockchainTransaction_broadcast.mockResolvedValue('ab'.repeat(32));
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('submission status is unknown');
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('verified signing request');
  expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledTimes(1);
});

it.each([0, -1, 1000004, NaN])('rejects invalid or insufficient fresh tip %s despite a prior mature tip', async height => {
  const f = await ready();
  f.client.blockchainHeaders_subscribe.mockResolvedValue({ height });
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow();
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it('prevents concurrent taps from submitting the same approved transaction twice', async () => {
  const f = await ready();
  let entered!: () => void;
  let finish!: (id: string) => void;
  const submitted = new Promise<void>(resolve => {
    entered = resolve;
  });
  f.client.blockchainTransaction_broadcast.mockImplementation(() => {
    entered();
    return new Promise<string>(resolve => {
      finish = resolve;
    });
  });
  const first = f.watch.broadcastTx(f.hex);
  await submitted;
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('already being submitted');
  expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledTimes(1);
  finish(bitcoin.Transaction.fromHex(f.hex).getId());
  await expect(first).resolves.toBe(true);
});

it('permits an explicit retry after a failed submission and rechecks evidence again', async () => {
  const f = await ready();
  f.client.blockchainTransaction_broadcast.mockRejectedValueOnce({ code: -26, message: 'rejected' });
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('server rejected');
  const reads = (global.fetch as jest.Mock).mock.calls.length;
  await expect(f.watch.broadcastTx(f.hex)).resolves.toBe(true);
  expect((global.fetch as jest.Mock).mock.calls.length).toBeGreaterThan(reads);
  expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledTimes(2);
  expect(f.client.blockchainTransaction_broadcast.mock.calls.every(call => call[0] === f.hex)).toBe(true);
});

// Regression coverage for returned-PSBT metadata, request invalidation and lagging explorer tips.
// Reconnect, signer-disable and confirmation-drop boundaries are already covered above.
type Fixture = Awaited<ReturnType<typeof ready>>;

function signedReturn(f: Fixture) {
  const cold = new XbtSegwitBech32Wallet();
  cold.setSecret(seed);
  const key = ECPairFactory(ecc).fromWIF(cold._getWifForAddress(f.watch._getExternalAddressByIndex(0))!);
  const signed = f.request.clone();
  signed.signInput(0, key);
  return { signed, key };
}

describe('returned PSBT metadata cannot change the authoritative request', () => {
  it('accepts a finalized return that omits key origins and UTXO metadata', async () => {
    const f = await ready();
    const { signed } = signedReturn(f);
    signed.finalizeInput(0);
    const stripped = bitcoin.Psbt.fromBase64(signed.toBase64());
    delete stripped.data.inputs[0].bip32Derivation;
    delete stripped.data.inputs[0].witnessUtxo;
    delete stripped.data.inputs[0].nonWitnessUtxo;
    stripped.data.outputs.forEach(output => delete output.bip32Derivation);
    const tx = f.watch.combinePsbt(f.request, stripped);
    expect(tx.toHex()).toBe(f.hex);
    await expect(f.watch.broadcastTx(tx.toHex())).resolves.toBe(true);
    expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledWith(f.hex);
  });

  it('keeps reviewed UTXO metadata when the return carries conflicting values', async () => {
    const f = await ready();
    const { signed } = signedReturn(f);
    const reviewed = f.request.data.inputs[0].witnessUtxo!;
    signed.data.inputs[0].witnessUtxo = { script: reviewed.script, value: reviewed.value + 1n };
    signed.data.inputs[0].nonWitnessUtxo = Buffer.alloc(60, 7);
    let tx: bitcoin.Transaction | undefined;
    try {
      tx = f.watch.combinePsbt(f.request, signed);
    } catch {
      // Rejecting a conflicting return is equally safe.
    }
    if (tx) {
      expect(tx.toHex()).toBe(f.hex);
      await expect(f.watch.broadcastTx(tx.toHex())).resolves.toBe(true);
      expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledWith(f.hex);
    } else {
      await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('verified signing request');
      expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
    }
  });

  it('does not let conflicting key origins authorize a modified transaction', async () => {
    const f = await ready();
    const { signed } = signedReturn(f);
    signed.data.inputs[0].bip32Derivation = [
      { masterFingerprint: Buffer.from('deadbeef', 'hex'), path: "m/84'/0'/0'/1/9", pubkey: Buffer.alloc(33, 2) },
    ];
    let tx: bitcoin.Transaction | undefined;
    try {
      tx = f.watch.combinePsbt(f.request, signed);
    } catch {
      // Rejecting is acceptable; authorizing different bytes is not.
    }
    if (tx) expect(tx.toHex()).toBe(f.hex);
    const changed = bitcoin.Transaction.fromHex(f.hex);
    changed.outs[0].value += 1n;
    await expect(f.watch.broadcastTx(changed.toHex())).rejects.toThrow('verified signing request');
    expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
  });

  it('rejects a return whose transaction differs from the reviewed request', async () => {
    const f = await ready();
    const { key } = signedReturn(f);
    const other = new bitcoin.Psbt();
    const input = f.request.txInputs[0];
    other.addInput({ hash: input.hash, index: input.index, witnessUtxo: f.request.data.inputs[0].witnessUtxo!, sighashType: 1 });
    other.addOutput({ script: f.request.txOutputs[0].script, value: f.request.txOutputs[0].value + 1000n });
    other.signInput(0, key);
    expect(() => f.watch.combinePsbt(f.request, other)).toThrow();
    await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('verified signing request');
    expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
  });
});

it('invalidates the previous signed return when a second request is prepared', async () => {
  const f = await ready();
  await f.watch.createStandardHardwareTransaction(
    [{ txid: f.parentId, vout: 0, value: 199000, address: f.watch._getExternalAddressByIndex(0), confirmations: 10 }],
    [{ address: f.watch._getExternalAddressByIndex(1), value: 40000 }],
    2,
    f.watch._getInternalAddressByIndex(0),
  );
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('verified signing request');
  expect(() => f.watch.combinePsbt(f.request, f.request)).toThrow('current reviewed signing request');
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

it.each([
  ['evidence host lags', 1000004, 1000009],
  ['anchor host lags', 1000009, 1000004],
])('fails closed when the %s leaves conflict depth below six', async (_name, evidence, anchor) => {
  const f = await ready();
  (global.fetch as jest.Mock).mockImplementation(async (url: string, options: any) => {
    if (!url.endsWith('/blocks/tip/height')) return f.response(url, options);
    const value = String(url.startsWith('https://mempool.space') ? anchor : evidence);
    return {
      ok: true,
      redirected: false,
      url,
      headers: { get: (name: string) => (name.toLowerCase() === 'date' ? new Date(2_000_000_000_000).toUTCString() : null) },
      text: async () => value,
    } as any;
  });
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow();
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});

describe('public iPhone one-send permission', () => {
  it.each<PublicAccount>(['unenrolled', 'unified', 'saved-standard'])(
    'round-trips and consumes a confirmed exception (%s account)',
    async account => {
      const f = await ready(account);
      const { watch, request, hex, client } = f;
      expect(watch.canUseStandardSignerOnce()).toBe(true);
      expect(request.data.inputs.map(input => input.sighashType)).toEqual([bitcoin.Transaction.SIGHASH_ALL]);
      expect(watch.replayCheckSkippedFor(request)).toBe(true);
      const { signed } = signedReturn(f);
      signed.finalizeInput(0);
      expect(watch.combinePsbt(request.toBase64(), signed.toBase64()).toHex()).toBe(hex);

      const fundingReads = client.blockchainTransaction_get.mock.calls.length;
      await expect(watch.broadcastTx(hex)).resolves.toBe(true);
      expect(client.blockchainTransaction_get.mock.calls.length).toBeGreaterThan(fundingReads);
      expect(client.blockchainTransaction_broadcast).toHaveBeenCalledWith(hex);
      expect(global.fetch).not.toHaveBeenCalled();
      await expect(watch.broadcastTx(hex)).rejects.toThrow();
      expect(() => watch.combinePsbt(request, signed)).toThrow();
      expect(client.blockchainTransaction_broadcast).toHaveBeenCalledTimes(1);
      expect(watch.useWithHardwareWalletEnabled()).toBe(account !== 'unenrolled');
      expect(watch.getHardwareSigningMode()).toBe(account === 'saved-standard' ? 'standard' : 'unified');
      await expect(watch.createStandardHardwareSend(f.coins, f.targets, 2, f.change)).rejects.toThrow();
      if (account === 'unified') {
        expect(watch.createTransaction(f.coins, f.targets, 2, f.change).psbt.data.inputs[0].sighashType).toBe(0x21);
      }
    },
  );

  it('rejects a changed signed return and a transport waiver without the reviewed wallet permission', async () => {
    const f = await ready('unified');
    await expect(BlueElectrum.broadcastStandardHardware(f.hex, f.request, () => {}, true)).rejects.toThrow();
    const changed = f.request.clone();
    changed.setLocktime(changed.locktime + 1);
    changed.signInput(0, signedReturn(f).key);
    expect(() => f.watch.combinePsbt(f.request, changed)).toThrow();
    await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow();
    expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('invalidates a reviewed waiver when the user starts a protected send', async () => {
    const f = await ready('unified');
    const { psbt } = f.watch.createTransaction(f.coins, f.targets, 2, f.change);
    expect(psbt.data.inputs[0].sighashType).toBe(0x21);
    expect(f.watch.replayCheckSkippedFor(psbt)).toBe(false);
    expect(() => f.watch.combinePsbt(f.request, signedReturn(f).signed)).toThrow();
    await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow();
    expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
  });

  it('discards a cancelled request before accepting a signer return', async () => {
    const f = await ready('unenrolled');
    f.watch.cancelStandardSignerOnce();
    expect(() => f.watch.combinePsbt(f.request, signedReturn(f).signed)).toThrow();
    await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow();
    expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
  });

  it.each([
    [true, 84, true],
    [false, 84, false],
    [true, 86, false],
  ] as const)('scopes the one-send action to XBT BIP84 accounts (XBT %s, purpose %s)', (xbt, purpose, eligible) => {
    mockInternalKeystone = false;
    const wallet = new WatchOnlyWallet();
    const descriptor = keystoneAccount.accounts.find(account => account.path === `m/${purpose}'/0'/0'`)!;
    wallet.xbt_network = xbt;
    wallet.setSecret('[' + keystoneAccount.masterFingerprint + '/' + purpose + 'h/0h/0h]' + descriptor.xpub).init();
    expect(wallet.canUseStandardSignerOnce()).toBe(eligible);
  });

  it('does not grant a saved Standard mode to an ordinary public account', async () => {
    const { watch } = await ready('unified');
    expect(() => watch.setHardwareSigningMode('standard')).toThrow();
    expect(watch.getHardwareSigningMode()).toBe('unified');
    watch.setMasterFingerprint(0);
    expect(watch.canUseStandardSignerOnce()).toBe(false);
  });
});

it('binds a mixed-input proof before export and checks the SHA reward again before broadcast', async () => {
  mockInternalKeystone = true;
  const f = minedFixture();
  const cold = new XbtSegwitBech32Wallet();
  cold.setSecret(seed);
  const wallet = new WatchOnlyWallet();
  wallet.xbt_network = true;
  wallet.setSecret('[73c5da0a/84h/0h/0h]' + cold.getXpub()).init();
  wallet.setUseWithHardwareWalletEnabled(true);
  wallet.setHardwareSigningMode('standard');
  const address = wallet._getExternalAddressByIndex(0);
  const rewards = [f.mined, f.sharedReward];
  const parents = rewards.map(reward => {
    const tx = new bitcoin.Transaction();
    tx.addInput(reward.getHash(), 0);
    tx.addOutput(bitcoin.address.toOutputScript(address), 70_000n);
    return tx;
  });
  const coins = parents.map(tx => ({ txid: tx.getId(), vout: 0, address, value: 70_000, confirmations: 10 }));
  const raws = Object.fromEntries([...parents, ...rewards].map(tx => [tx.getId(), tx.toHex()]));
  mockClient = clientFor(
    raws,
    coins.map(c => ({ tx_hash: c.txid, height: 1_000_000 })),
  );
  expect(await BlueElectrum.ensureConnected()).toBe(true);
  jest
    .spyOn(wallet._hdWalletInstance!, 'getTransactions')
    .mockReturnValue(parents.map(tx => ({ txid: tx.getId(), rawHex: tx.toHex(), confirmations: 10 })) as any);

  const tip = Buffer.alloc(80);
  tip.writeUInt32LE(2_000_000_000, 68);
  const tipHash = Buffer.from(bitcoin.crypto.hash256(tip)).reverse().toString('hex');
  let tipHeight = f.anchor.height + 99;
  const urls: string[] = [];
  global.fetch = jest.fn(async (url: string) => {
    urls.push(url);
    const path = new URL(url).pathname.replace(/^.*?\/api/, '');
    const values: Record<string, string> = {
      '/block-height/961640': checkpoint,
      '/blocks/tip/height': String(tipHeight),
      ['/block-height/' + tipHeight]: tipHash,
      ['/block/' + tipHash + '/header']: tip.toString('hex'),
      ['/block-height/' + f.anchor.height]: f.anchor.blockHash,
      ['/block/' + f.anchor.blockHash + '/txid/0']: f.canonical.getId(),
      ['/block/' + f.anchor.blockHash + '/header']: f.proof.header,
      ['/block/' + f.anchor.blockHash]: JSON.stringify({ id: f.anchor.blockHash, height: f.anchor.height, tx_count: 2 }),
      ['/tx/' + f.canonical.getId() + '/hex']: f.canonical.toHex(),
      ['/tx/' + f.canonical.getId() + '/merkle-proof']: JSON.stringify({ block_height: f.anchor.height, pos: 0, merkle: f.proof.merkle }),
    };
    if (!(path in values)) throw new Error('Unexpected synthetic request');
    return {
      ok: true,
      redirected: false,
      url,
      headers: { get: (name: string) => (name === 'date' ? new Date(2_000_000_000_000).toUTCString() : null) },
      text: async () => values[path],
    };
  }) as any;

  await wallet.prepareStandardHardwareSigning(coins);
  const recipient = cold._getExternalAddressByIndex(1);
  const change = wallet._getInternalAddressByIndex(0);
  expect(() => wallet.createTransaction([coins[1]], [{ address: recipient, value: 40_000 }], 1, change)).toThrow('exclusive input');
  const { psbt: request } = await wallet.createStandardHardwareSend(coins, [{ address: recipient, value: 100_000 }], 1, change);
  expect(request.inputCount).toBe(2);
  const signed = request.clone();
  signed.signAllInputs(ECPairFactory(ecc).fromWIF(cold._getWifForAddress(address)!));
  const hex = wallet.combinePsbt(request, signed).toHex();
  expect(wallet.replayCheckSkippedFor(request)).toBe(false);
  tipHeight--;
  await expect(wallet.broadcastTx(hex)).rejects.toThrow();
  expect(mockClient.blockchainTransaction_broadcast).not.toHaveBeenCalled();
  tipHeight++;
  // The reviewed XBT-exclusive ancestry survives a transient provider failure,
  // but broadcast still requires a new complete two-source proof.
  (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('temporary HTTPS failure'));
  await expect(wallet.broadcastTx(hex)).resolves.toBe(true);
  expect(mockClient.blockchainTransaction_broadcast).toHaveBeenCalledWith(hex);
  expect(mockClient.blockchainTransaction_broadcast).toHaveBeenCalledTimes(1);
  for (const coin of coins) expect(urls.join(' ')).not.toContain(coin.txid);
});

it('does not allow a second protected submission after a socket drops following submit', async () => {
  const f = await ready();
  f.client.blockchainTransaction_broadcast.mockRejectedValueOnce(new Error('socket dropped'));
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('submission status is unknown');
  await expect(f.watch.broadcastTx(f.hex)).rejects.toThrow('verified signing request');
  expect(f.client.blockchainTransaction_broadcast).toHaveBeenCalledTimes(1);
});

it('cannot reuse a funding proof for a different unsigned transaction after export', async () => {
  const f = await ready();
  const differentTargets = f.targets.map(target => ({ ...target, value: target.value! - 1000 }));
  expect(() => f.watch.createTransaction(f.coins, differentTargets, 2, f.change)).toThrow('reviewed unsigned transaction');
  expect(f.client.blockchainTransaction_broadcast).not.toHaveBeenCalled();
});
