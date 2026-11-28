import { NativeModules } from 'react-native';
import { XBT_MAINNET_CHECKPOINT_HEIGHT } from './electrum-checkpoint';
import { validateSeparationRequest } from './separation-http-policy';
import type { SeparationHTTPResponse } from './separation-http';

type ProofHTTP = {
  get(id: string, url: string, limit: number): Promise<{ status: number; url: string; body: string; serverTime: number }>;
  readXbtTip?(id: string): Promise<{ height: number; hash: string }>;
  cancel(id: string): void;
};
let serial = 0;

function nativeRead<T>(signal: AbortSignal, cancel: (id: string) => void, read: (id: string) => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error('Separation evidence request canceled');
  const id = 'proof-' + Date.now().toString(36) + '-' + (++serial).toString(36);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, response?: T) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(response!);
    };
    const abort = () => {
      finish(new Error('Separation evidence request canceled'));
      try {
        cancel(id);
      } catch {
        /* Native timer still bounds the request. */
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    try {
      read(id).then(
        value => finish(undefined, value),
        () => finish(new Error('Separation evidence request failed')),
      );
    } catch {
      finish(new Error('Separation evidence request failed'));
    }
  });
}

// Mobile proof requests always use the native transport, which refuses redirects before disclosure.
export async function getSeparationHTTPResponse(url: string, limit: number, signal: AbortSignal): Promise<SeparationHTTPResponse> {
  validateSeparationRequest(url, limit);
  const native = NativeModules.RedWalletSeparationHTTP as ProofHTTP | undefined;
  if (!native?.get || !native.cancel) throw new Error('Native separation evidence transport is unavailable');
  const result = await nativeRead(
    signal,
    id => native.cancel(id),
    id => native.get(id, url, limit),
  );
  if (
    !result ||
    result.status !== 200 ||
    result.url !== url ||
    typeof result.body !== 'string' ||
    !Number.isInteger(result.serverTime) ||
    result.serverTime < 0 ||
    result.serverTime > 0xffffffff ||
    Buffer.byteLength(result.body, 'utf8') > limit
  )
    throw new Error('Invalid separation evidence response');
  return result;
}

// Qualification reader for verifyMinedRequestFunding. A release has no reference until one is explicitly pinned.
export async function readIndependentXbtTip(signal: AbortSignal): Promise<{ height: number; hash: string }> {
  const native = NativeModules.RedWalletSeparationHTTP as ProofHTTP | undefined;
  if (!native?.readXbtTip || !native.cancel) throw new Error('Independent XBT tip unavailable');
  const tip = await nativeRead(
    signal,
    id => native.cancel(id),
    id => native.readXbtTip!(id),
  );
  if (
    !tip ||
    !Number.isInteger(tip.height) ||
    tip.height < XBT_MAINNET_CHECKPOINT_HEIGHT ||
    tip.height > 0x7fffffff ||
    typeof tip.hash !== 'string' ||
    tip.hash.length !== 64 ||
    !/^[0-9a-f]+$/.test(tip.hash)
  ) {
    throw new Error('Invalid independent XBT tip');
  }
  return { height: tip.height, hash: tip.hash };
}

export async function getSeparationHTTP(url: string, limit: number, signal: AbortSignal): Promise<string> {
  return (await getSeparationHTTPResponse(url, limit, signal)).body;
}
