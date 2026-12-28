import { Transaction, crypto } from 'bitcoinjs-lib';
import { verifyPublicFundingSeparation } from '../../class/xbt/separation-service';
const checkpoint = '00000000000000000001d82da6ecccf08e07afa383f9212b0e1b95cc72430c00';
const networkTime = 2_000_000_000;
const tipHeader = Buffer.alloc(80, 5);
tipHeader.writeUInt32LE(networkTime - 600, 68);
const tipHash = Buffer.from(crypto.hash256(tipHeader)).reverse().toString('hex');
const originalFetch = global.fetch;
function fixture() {
  const parent = new Transaction();
  parent.addInput(Buffer.alloc(32, 1), 0);
  parent.addOutput(Buffer.from('0014' + '02'.repeat(20), 'hex'), 1000n);
  const conflict = parent.clone();
  conflict.outs[0].value = 900n;
  const header = Buffer.alloc(80);
  const sibling = Buffer.alloc(32, 3);
  Buffer.from(crypto.hash256(Buffer.concat([sibling, conflict.getHash()]))).copy(header, 36);
  const hash = Buffer.from(crypto.hash256(header)).reverse().toString('hex');
  const spent = {
    spent: true,
    txid: conflict.getId(),
    status: { confirmed: true, block_height: 1000000, block_hash: hash },
  };
  const calls: string[] = [];
  let rewrite = (_url: string, value: string) => value;
  let rewriteTime = (_url: string, value: number) => value;
  global.fetch = jest.fn(async (url: any, options: any) => {
    calls.push(url);
    expect(options.method).toBe('GET');
    expect(options.credentials).toBe('omit');
    expect(options.headers['Cache-Control']).toContain('no-store');
    let value: string;
    if (url.endsWith('/block-height/961640')) value = checkpoint;
    else if (url.endsWith('/blocks/tip/height')) value = '1000005';
    else if (url.endsWith('/block-height/1000005')) value = tipHash;
    else if (url.endsWith('/block/' + tipHash + '/header')) value = tipHeader.toString('hex');
    else if (url.includes('/outspend/')) value = JSON.stringify(spent);
    else if (url.endsWith('/hex')) value = conflict.toHex();
    else if (url.endsWith('/merkle-proof'))
      value = JSON.stringify({
        block_height: 1000000,
        pos: 1,
        merkle: [Buffer.from(sibling).reverse().toString('hex')],
      });
    else if (url.endsWith('/header')) value = header.toString('hex');
    else if (url.endsWith('/block-height/1000000')) value = hash;
    else if (url.endsWith('/block/' + hash)) value = JSON.stringify({ id: hash, height: 1000000, tx_count: 2 });
    else throw new Error('Unexpected URL');
    return {
      ok: true,
      redirected: false,
      url,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'date' ? new Date(rewriteTime(url, networkTime) * 1000).toUTCString() : null),
      },
      text: async () => rewrite(url, value),
    } as any;
  });
  return {
    parent,
    conflict,
    spent,
    hash,
    calls,
    rewrite: (fn: typeof rewrite) => {
      rewrite = fn;
    },
    rewriteTime: (fn: typeof rewriteTime) => {
      rewriteTime = fn;
    },
  };
}
afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});
it('checks complete proof against both current chain views and rechecks anchors', async () => {
  const f = fixture();
  await verifyPublicFundingSeparation([f.parent], () => {});
  expect(f.calls.filter(url => url.includes('mempool.space') && url.endsWith('/block-height/1000000'))).toHaveLength(2);
  expect(f.calls.every(url => !url.includes('/address/') && !url.includes('xpub') && !url.includes('psbt'))).toBe(true);
});
it('checks the header at the common tip before and after collecting proofs', async () => {
  const f = fixture();
  await verifyPublicFundingSeparation([f.parent], () => {});
  expect(f.calls.filter(url => url.endsWith('/block/' + tipHash + '/header'))).toHaveLength(2);
});

it('rejects different block hashes at the same tip height', async () => {
  const f = fixture();
  f.rewrite((url, value) => (url.includes('mempool.space') && url.endsWith('/block-height/1000005') ? '11'.repeat(32) : value));
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
  expect(f.calls.some(url => url.includes('/outspend/'))).toBe(false);
});

it.each(['00'.repeat(80), '00'.repeat(79), 'zz'.repeat(80)])('rejects an invalid tip header on recheck %#', async header => {
  const f = fixture();
  let reads = 0;
  f.rewrite((url, value) => (url.endsWith('/block/' + tipHash + '/header') && ++reads === 2 ? header : value));
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
  expect(reads).toBe(2);
});

it('blocks absent or mempool conflicts rather than treating absence as protection', async () => {
  const f = fixture();
  f.spent.spent = false;
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
  f.spent.spent = true;
  f.spent.status.confirmed = false;
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
});
it('blocks the same body even when the source labels it spent', async () => {
  const f = fixture();
  f.spent.txid = f.parent.getId();
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
});
it('rejects a wrong chain before any transaction lookup', async () => {
  const f = fixture();
  f.rewrite((url, value) => (url.endsWith('/961640') ? 'ff'.repeat(32) : value));
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
  expect(f.calls.some(url => url.includes('/tx/'))).toBe(false);
});
it('rejects a disagreement between independent block hashes', async () => {
  const f = fixture();
  f.rewrite((url, value) => (url.includes('mempool.space') && url.endsWith('/1000000') ? 'ff'.repeat(32) : value));
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
});
it('detects a reorg during proof collection', async () => {
  const f = fixture();
  let seen = 0;
  f.rewrite((url, value) => (url.includes('mempool.space') && url.endsWith('/1000000') && ++seen > 1 ? 'ff'.repeat(32) : value));
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
});
it.each(['1000004', '999999', '1000005.5', 'NaN'])('rejects insufficient or malformed tip %s', tip => {
  const f = fixture();
  f.rewrite((url, value) => (url.endsWith('/blocks/tip/height') ? tip : value));
  return expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
});
it('rejects mismatched raw transactions and malformed proofs', async () => {
  const f = fixture();
  f.rewrite((url, value) => (url.endsWith('/hex') ? f.parent.toHex() : value));
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toMatchObject({
    reason: 'INVALID_PROOF',
    stage: 'PROOF_CHECK',
  });
  f.rewrite((url, value) => (url.endsWith('/merkle-proof') ? '{"block_height":1000001}' : value));
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
});
it('checks every funding transaction, not just the first', async () => {
  const f = fixture();
  const unrelated = f.parent.clone();
  unrelated.ins[0].index = 2;
  await expect(verifyPublicFundingSeparation([f.parent, unrelated], () => {})).rejects.toThrow();
});
it('stops new requests when the signing review is canceled', async () => {
  const f = fixture();
  await expect(
    verifyPublicFundingSeparation([f.parent], () => {
      if (f.calls.length > 1) throw new Error('canceled');
    }),
  ).rejects.toThrow('canceled');
  expect(f.calls.length).toBeLessThanOrEqual(2);
});
it('fails closed on an unavailable provider', async () => {
  const f = fixture();
  global.fetch = jest.fn(async () => {
    throw new Error('offline');
  });
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow('TRANSPORT');
});
it('bounds input counts before making requests', async () => {
  const f = fixture();
  await expect(verifyPublicFundingSeparation(Array(65).fill(f.parent), () => {})).rejects.toThrow();
  expect(f.calls).toHaveLength(0);
});

it('rejects independently reported tree-size disagreement', async () => {
  const f = fixture();
  f.rewrite((url, value) =>
    url.includes('mempool.space') && url.endsWith('/block/' + f.hash)
      ? JSON.stringify({ id: f.hash, height: 1000000, tx_count: 9 })
      : value,
  );
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();
});

// Each parent has a different outpoint, conflict and anchored block. This
// reaches the full request budget, including two final lookups per block.
it.each([13, 64])('verifies %i distinct funding parents within the bounded request budget', async count => {
  const routes = new Map<string, string>();
  routes.set('/block-height/961640', checkpoint);
  routes.set('/blocks/tip/height', '1000100');
  routes.set('/block-height/1000100', tipHash);
  routes.set('/block/' + tipHash + '/header', tipHeader.toString('hex'));
  const parents: Transaction[] = [];
  for (let index = 0; index < count; index++) {
    const parent = new Transaction();
    parent.addInput(Buffer.alloc(32, index + 1), 0);
    parent.addOutput(Buffer.from('0014' + '02'.repeat(20), 'hex'), 1000n);
    const conflict = parent.clone();
    conflict.outs[0].value = 900n;
    const header = Buffer.alloc(80);
    const sibling = Buffer.alloc(32, 3);
    Buffer.from(crypto.hash256(Buffer.concat([sibling, conflict.getHash()]))).copy(header, 36);
    const hash = Buffer.from(crypto.hash256(header)).reverse().toString('hex');
    const height = 1000000 + index;
    routes.set(
      '/tx/' + Buffer.from(parent.ins[0].hash).reverse().toString('hex') + '/outspend/0',
      JSON.stringify({
        spent: true,
        txid: conflict.getId(),
        status: { confirmed: true, block_height: height, block_hash: hash },
      }),
    );
    routes.set('/tx/' + conflict.getId() + '/hex', conflict.toHex());
    routes.set(
      '/tx/' + conflict.getId() + '/merkle-proof',
      JSON.stringify({
        block_height: height,
        pos: 1,
        merkle: [Buffer.from(sibling).reverse().toString('hex')],
      }),
    );
    routes.set('/block/' + hash + '/header', header.toString('hex'));
    routes.set('/block-height/' + height, hash);
    routes.set('/block/' + hash, JSON.stringify({ id: hash, height, tx_count: 2 }));
    parents.push(parent);
  }
  global.fetch = jest.fn(async (url: any) => {
    const value = routes.get(new URL(url).pathname.replace('/api', ''));
    if (!value) throw new Error('Unexpected proof request');
    return {
      ok: true,
      redirected: false,
      url,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'date' ? new Date(networkTime * 1000).toUTCString() : null),
      },
      text: async () => value,
    } as any;
  });
  await verifyPublicFundingSeparation(parents, () => {});
  expect(global.fetch).toHaveBeenCalledTimes(12 + count * 10);
});

it('budgets skipped candidate inputs before a confirmed conflict', async () => {
  const f = fixture();
  // Preserve the first input, but place it last so all 64 outspends are queried.
  for (let index = 1; index < 64; index++) f.parent.addInput(Buffer.alloc(32, 4), index);
  f.parent.ins.reverse();
  f.rewrite((url, value) => (url.includes('/outspend/') && !url.endsWith('/outspend/0') ? '{"spent":false}' : value));
  await verifyPublicFundingSeparation([f.parent], () => {});
  expect(f.calls.filter(url => url.includes('/outspend/'))).toHaveLength(64);
});

it('rejects an oversized parent anywhere in the batch before contacting a provider', async () => {
  const f = fixture();
  const tooLarge = f.parent.clone();
  for (let index = 1; index < 65; index++) tooLarge.addInput(Buffer.alloc(32, 4), index);
  await expect(verifyPublicFundingSeparation([f.parent, tooLarge], () => {})).rejects.toThrow();
  expect(f.calls).toHaveLength(0);
});

describe('proof collection deadline', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('permits a fast verification when the wall clock jumps forward', async () => {
    const f = fixture();
    f.rewrite((url, value) => {
      if (url.endsWith('/blocks/tip/height')) jest.setSystemTime(Date.now() + 3600000);
      return value;
    });
    await expect(verifyPublicFundingSeparation([f.parent], () => {})).resolves.toBeUndefined();
  });

  it('enforces the elapsed-time limit even if the wall clock moves back', async () => {
    const f = fixture();
    // Advance elapsed time at the authorization check after both checkpoint
    // reads have started, before collecting any funding proof.
    let paused = false;
    const authorize = () => {
      if (!paused && f.calls.length === 2) {
        paused = true;
        jest.setSystemTime(Date.now() - 3600000);
        jest.advanceTimersByTime(45000);
      }
    };
    await expect(verifyPublicFundingSeparation([f.parent], authorize)).rejects.toThrow('Coin separation could not be verified');
    expect(f.calls.some(url => url.endsWith('/merkle-proof'))).toBe(false);
  });
});

it('rejects tip-time disagreement between the fixed proof providers', async () => {
  const f = fixture();

  f.rewriteTime((url, value) => (url.includes('mempool.space') ? value + 121 : value));

  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toThrow();

  expect(f.calls.some(url => url.includes('/outspend/'))).toBe(false);
});

it('distinguishes an evidence-check refusal from the transport response stage', async () => {
  const f = fixture();
  f.spent.spent = false;
  await expect(verifyPublicFundingSeparation([f.parent], () => {})).rejects.toMatchObject({
    reason: 'INVALID_PROOF',
    stage: 'EVIDENCE_CHECK',
  });
});

it('keeps malformed metadata diagnostics separate and does not include provider text', async () => {
  const f = fixture();
  f.rewrite((url, value) => (url.endsWith('/merkle-proof') ? 'private provider text' : value));
  try {
    await verifyPublicFundingSeparation([f.parent], () => {});
    throw new Error('Unexpected success');
  } catch (error) {
    expect(error).toMatchObject({ reason: 'INVALID_PROOF', stage: 'EVIDENCE_CHECK' });
    expect(String(error)).not.toContain('private provider text');
  }
});
