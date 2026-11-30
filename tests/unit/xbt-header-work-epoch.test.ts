import { createHash } from 'crypto';

import * as hashes from '../../class/xbt/block-header-hash';
import { XBT_MAINNET_CHECKPOINT_HASH, XBT_MAINNET_CHECKPOINT_HEIGHT } from '../../class/xbt/electrum-checkpoint';
import { XbtHeaderWork } from '../../class/xbt/header-work';

test('carries checkpoint work and effective timestamps through two difficulty changes', () => {
  // Substitute cheap, deterministic low hashes. The archived-header test exercises real XBT PoW.
  const syntheticHash = (header: Buffer) => '0'.repeat(48) + createHash('sha256').update(header).digest('hex').slice(-16);
  const spy = jest.spyOn(hashes, 'xbtV2BlockHash').mockImplementation(syntheticHash);
  try {
    const chain = new XbtHeaderWork();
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
        ? startTime + 2 * epochSeconds - 1200 * (firstBoundary - 1 - height)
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
