import { createHash } from 'crypto';

import * as hashes from '../../class/xbt/block-header-hash';
import {
  XBT_MAINNET_CHECKPOINT_HASH,
  XBT_MAINNET_CHECKPOINT_HEADER,
  XBT_MAINNET_CHECKPOINT_HEIGHT,
} from '../../class/xbt/electrum-checkpoint';
import { XbtHeaderWork } from '../../class/xbt/header-work';
import { linkParents } from '../helpers/mined-ancestry-fixture';

test('carries checkpoint work and effective timestamps through two difficulty changes', () => {
  // Substitute cheap, deterministic low hashes. The archived-header test exercises real XBT PoW.
  const syntheticHash = (header: Buffer) => '0'.repeat(48) + createHash('sha256').update(header).digest('hex').slice(-16);
  const spy = jest.spyOn(hashes, 'xbtV2BlockHash').mockImplementation(syntheticHash);
  try {
    const chain = new XbtHeaderWork(1800000000);
    const epochSeconds = 14 * 86400;
    const startTime = 1786219932; // Knots checkpoint 961632.
    const firstBoundary = 963648;
    const secondBoundary = firstBoundary + 2016;
    const originalBits = 0x1a008d4f;
    const doubledBits = 0x1a011a9e;
    let previous = XBT_MAINNET_CHECKPOINT_HASH;
    let batch: Buffer[] = [];
    for (let height = XBT_MAINNET_CHECKPOINT_HEIGHT + 1; height <= secondBoundary; height++) {
      const header = Buffer.alloc(164);
      header.writeInt32LE(-1, 0);
      Buffer.from(previous, 'hex').reverse().copy(header, 4);
      header.writeInt32LE(height, 128);
      const firstEpoch = height < firstBoundary;
      const bits = firstEpoch || height === secondBoundary ? originalBits : doubledBits;
      header.writeUInt32LE(bits, 72);
      const seconds = firstEpoch
        ? startTime + 2 * epochSeconds - 250 * (firstBoundary - 1 - height)
        : startTime + 2 * epochSeconds + 600 + Math.floor(((height - firstBoundary) * (epochSeconds / 2)) / 2015);
      header[110] = 4;
      // Distinct offsets at the end and start of an epoch exercise both effective timestamps.
      const offset = firstEpoch ? 120 : 360;
      header.writeUInt32LE(seconds - offset, 68);
      header.writeUInt32LE(offset, 104);
      if (height === firstBoundary || height === secondBoundary) {
        const wrong = Buffer.from(header);
        wrong.writeUInt32LE(height === firstBoundary ? originalBits : doubledBits, 72);
        expect(() => chain.append([...batch, wrong])).toThrow('Unexpected XBT difficulty');
      }
      previous = syntheticHash(header);
      batch.push(header);
      if (batch.length === 256 || height === secondBoundary) {
        chain.append(batch);
        batch = [];
      }
    }
    const tip = chain.append([]);
    const originalTarget = 0x8d4fn * 2n ** 184n;
    const work = (target: bigint) => 2n ** 256n / (target + 1n);
    expect(tip.hash).toBe(previous);
    expect(tip.height).toBe(secondBoundary);
    expect(tip.bits).toBe(originalBits);
    expect(tip.workSinceCheckpoint).toBe(
      BigInt(firstBoundary - XBT_MAINNET_CHECKPOINT_HEIGHT) * work(originalTarget) + 2016n * work(2n * originalTarget),
    );
  } finally {
    spy.mockRestore();
  }
});

test('checks the preceding eleven effective times across batches and preserves the window after rejection', () => {
  const checkpointTime = 1788070477;
  const chain = new XbtHeaderWork(checkpointTime + 100);
  const id = (height: number) => height.toString(16).padStart(64, '0');
  const spy = jest.spyOn(hashes, 'xbtV2BlockHash').mockImplementation(header => id(header.readInt32LE(128)));
  const header = (index: number, wireTime: number, offset = 0) => {
    const raw = Buffer.alloc(164);
    const height = XBT_MAINNET_CHECKPOINT_HEIGHT + index;
    raw.writeUInt32LE(0x80000004, 0);
    Buffer.from(index === 1 ? XBT_MAINNET_CHECKPOINT_HASH : id(height - 1), 'hex')
      .reverse()
      .copy(raw, 4);
    raw.writeUInt32LE(wireTime, 68);
    raw.writeUInt32LE(0x1a008d4f, 72);
    raw.writeUInt32LE(offset, 104);
    raw[110] = 4;
    raw.writeInt32LE(height, 128);
    return raw;
  };
  try {
    expect(() => chain.append([header(1, checkpointTime)])).toThrow('checkpoint parent times');
    expect(() => new XbtHeaderWork(checkpointTime, Array(11).fill('00'.repeat(80)))).toThrow('parent header mismatch');
    for (let index = 1; index <= 10; index++) chain.append([header(index, checkpointTime + index)]);
    expect(() => chain.append([header(11, checkpointTime + 4, 1)])).toThrow('at or below median');
    expect(() => chain.append([header(11, 0xffffff00, 0x200)])).toThrow('at or below median');
    // Above the median is valid even if earlier than the preceding block.
    const next = header(11, checkpointTime + 4, 2);
    expect(() => chain.append([next, header(12, checkpointTime + 6)])).toThrow('at or below median');
    expect(chain.append([next, header(12, checkpointTime + 7)]).height).toBe(XBT_MAINNET_CHECKPOINT_HEIGHT + 12);
  } finally {
    spy.mockRestore();
  }
});

test('uses hash-linked checkpoint parents for a valid first successor earlier than the checkpoint', () => {
  const checkpoint = Buffer.from(XBT_MAINNET_CHECKPOINT_HEADER, 'hex');
  const time = checkpoint.readUInt32LE(68);
  const parentMedian = time - 100;
  const parents = linkParents(checkpoint, parentMedian);
  const hash = hashes.xbtV2BlockHash(checkpoint);
  // Change the test anchor only. All eleven legacy parent links are real double-SHA256 hashes.
  jest.isolateModules(() => {
    jest.doMock('../../class/xbt/electrum-checkpoint', () => ({
      ...jest.requireActual('../../class/xbt/electrum-checkpoint'),
      XBT_MAINNET_CHECKPOINT_HEADER: checkpoint.toString('hex'),
      XBT_MAINNET_CHECKPOINT_HASH: hash,
    }));
    try {
      const { XbtHeaderWork: SyntheticWork } =
        jest.requireActual<typeof import('../../class/xbt/header-work')>('../../class/xbt/header-work');
      const syntheticHashes = jest.requireActual<typeof hashes>('../../class/xbt/block-header-hash');
      const cheapWork = jest.spyOn(syntheticHashes, 'xbtV2BlockHash').mockReturnValue('0'.repeat(63) + '1');
      try {
        const successor = Buffer.from(checkpoint);
        Buffer.from(hash, 'hex').reverse().copy(successor, 4);
        successor.writeInt32LE(XBT_MAINNET_CHECKPOINT_HEIGHT + 1, 128);
        const chain = new SyntheticWork(time, parents);
        successor.writeUInt32LE(parentMedian, 68);
        expect(() => chain.append([successor])).toThrow('at or below median');
        successor.writeUInt32LE(parentMedian + 1, 68);
        expect(() => new SyntheticWork(time).append([successor])).toThrow('checkpoint parent times');
        expect(chain.append([successor]).time).toBe(parentMedian + 1);
      } finally {
        cheapWork.mockRestore();
      }
    } finally {
      jest.dontMock('../../class/xbt/electrum-checkpoint');
    }
  });
});
