import { authenticatedParentTimes, xbtV2BlockHash } from './block-header-hash';
import { XBT_MAINNET_CHECKPOINT_HASH, XBT_MAINNET_CHECKPOINT_HEADER, XBT_MAINNET_CHECKPOINT_HEIGHT } from './electrum-checkpoint';

const checkpointHeader = Buffer.from(XBT_MAINNET_CHECKPOINT_HEADER, 'hex');
const interval = 2016;
const timespan = 14 * 86400;
const limit = (1n << 224n) - 1n;

function target(bits: number): bigint {
  return BigInt(bits & 0x7fffff) << BigInt(8 * ((bits >>> 24) - 3));
}

// GetCompact for a positive unsigned work target.
function compact(value: bigint): number {
  let size = Math.ceil(value.toString(16).length / 2);
  let word = Number(value >> BigInt(8 * (size - 3)));
  if (word & 0x800000) {
    size++;
    word >>>= 8;
  }
  return size * 0x1000000 + word;
}

export function retargetXbtWork(previousBits: number, elapsedSeconds: number): number {
  const elapsed = Math.min(timespan * 4, Math.max(timespan / 4, elapsedSeconds));
  const adjusted = (target(previousBits) * BigInt(elapsed)) / BigInt(timespan);
  return compact(adjusted > limit ? limit : adjusted);
}

// Offline work and linkage only. A valid suffix can still be stale or on a losing fork.
export class XbtHeaderWork {
  private state = {
    height: XBT_MAINNET_CHECKPOINT_HEIGHT,
    hash: XBT_MAINNET_CHECKPOINT_HASH,
    bits: checkpointHeader.readUInt32LE(72),
    time: checkpointHeader.readUInt32LE(68),
    // Timestamp of Knots checkpoint 961632, the start of the activation epoch.
    epochStart: 1786219932,
    workSinceCheckpoint: 0n,
  };

  private recentTimes: number[];

  // Supply a reference clock for this offline evaluation. It does not authenticate the best tip.
  constructor(
    private readonly referenceTime: number,
    checkpointParents?: readonly string[],
  ) {
    if (!Number.isSafeInteger(referenceTime) || referenceTime < 0 || referenceTime > 0xffffffff)
      throw new Error('Invalid XBT reference time');
    const older =
      checkpointParents === undefined ? [] : authenticatedParentTimes(checkpointHeader, checkpointParents).slice(0, 10).reverse();
    this.recentTimes = [...older, this.state.time];
  }

  append(headers: readonly Buffer[]) {
    const next = { ...this.state };
    const times = [...this.recentTimes];
    for (const header of headers) {
      const height = next.height + 1;
      if (header.length !== 164 || header.readInt32LE(128) !== height) throw new Error('Invalid XBT header height or size');
      // At this mainnet checkpoint BIP65 is active: the v2 marker must be set and the base version at least four.
      if (header.readUInt32LE(0) < 0x80000004) throw new Error('Invalid XBT header version');
      if (header[110] >= 0x40) throw new Error('Reserved XBT header flags');
      if (Buffer.from(header.subarray(4, 36)).reverse().toString('hex') !== next.hash) throw new Error('Disconnected XBT header');
      const boundary = height % interval === 0;
      const bits = boundary ? retargetXbtWork(next.bits, next.time - next.epochStart) : next.bits;
      if (header.readUInt32LE(72) !== bits) throw new Error('Unexpected XBT difficulty');
      const offset = header[110] & 4 ? header.readUInt32LE(104) : 0;
      const time = (header.readUInt32LE(68) + offset) >>> 0;
      if (time > this.referenceTime + 7200) throw new Error('XBT header time too far in the future');
      if (times.length === 11) {
        if (time <= [...times].sort((a, b) => a - b)[5]) throw new Error('XBT header time at or below median');
      } else if (time <= Math.max(...times)) {
        // A valid pinned checkpoint is later than its parent median. At most five unknown
        // predecessors can exceed it. A time above every observed time therefore clears MTP.
        // For other early timestamps, require the authenticated pre-checkpoint window.
        throw new Error('Need authenticated XBT checkpoint parent times');
      }
      const hash = xbtV2BlockHash(header);
      const required = target(bits);
      if (required <= 0n || BigInt('0x' + hash) > required) throw new Error('Insufficient XBT header work');
      if (times.length === 11) times.shift();
      times.push(time);
      next.time = time;
      if (boundary) next.epochStart = next.time;
      next.height = height;
      next.hash = hash;
      next.bits = bits;
      next.workSinceCheckpoint += (1n << 256n) / (required + 1n);
    }
    this.recentTimes = times;
    this.state = next;
    return { ...next };
  }
}
