import { sha256 } from '@noble/hashes/sha256';
import { Buffer } from 'buffer';
import * as Keychain from 'react-native-keychain';

import { nativeBridgeRequest } from './http';
import { hasInvoiceFeature, hashPattern, readBridgeInvoice } from './invoice';
import type { LndPaymentState } from '../lnd-payment-status';

const origin = 'https://lightningfork.com';
export const lightningForkHistory = origin + '/history';
const limitsUrl = origin + '/v2/swap/submarine';
const active = new Set<string>();
export const lightningForkHandoffMessage =
  'This invoice was handed to LightningFork. Check its history in the same browser before paying again.';

type ReviewedInvoice = {
  invoice: string;
  hash: string;
  sats: string;
  bolt12Token?: string;
};

export function canUseLightningFork(review: ReviewedInvoice): boolean {
  if (review.bolt12Token) return false;
  try {
    const invoice = readBridgeInvoice(review.invoice);
    return (
      invoice.hash === review.hash &&
      invoice.expiresAt > Math.floor(Date.now() / 1000) &&
      invoice.msat === review.sats + '000' &&
      hasInvoiceFeature(invoice.featureWords, 512) &&
      ![513, 30, 31].some(bit => hasInvoiceFeature(invoice.featureWords, bit))
    );
  } catch {
    return false;
  }
}

// A per-hash marker allows concurrent handoffs for different invoices without a read/modify/write race.
// Keychain stores no invoice, amount, recipient or refund key. Its service name omits the payment hash.
function markerService(hash: string): string {
  if (!hashPattern.test(hash)) throw new Error('Invalid invoice reference.');
  return 'com.redwallet.lightningfork.v1.' + Buffer.from(sha256(Buffer.from(hash, 'hex'))).toString('hex');
}

export async function wasHandedToLightningFork(hash: string): Promise<boolean> {
  return !!(await Keychain.getGenericPassword({ service: markerService(hash) }));
}

// Both payment buttons use this guard. A browser handoff can outlive the screen or the app.
export async function withInvoiceRoute<T>(hash: string, operation: () => Promise<T>): Promise<T> {
  if (active.has(hash)) throw new Error('This invoice is already being handled.');
  active.add(hash);
  try {
    if (await wasHandedToLightningFork(hash)) throw new Error(lightningForkHandoffMessage);
    return await operation();
  } finally {
    active.delete(hash);
  }
}

async function checkLimits(sats: number): Promise<void> {
  const response = await nativeBridgeRequest(limitsUrl, { method: 'GET' });
  if (!response.ok) throw new Error('LightningFork limits are unavailable.');
  let limits;
  try {
    limits = JSON.parse(await response.text())?.BTC?.BTC?.limits;
  } catch {
    throw new Error('LightningFork returned invalid limits.');
  }
  const min = limits?.minimalBatched || limits?.minimal;
  const max = limits?.maximal;
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min <= 0 || max < min)
    throw new Error('LightningFork returned invalid limits.');
  if (sats < min || sats > max)
    throw new Error('LightningFork accepts invoices from ' + min.toLocaleString() + ' to ' + max.toLocaleString() + ' sats.');
}

export async function openLightningFork(
  review: ReviewedInvoice,
  status: () => Promise<LndPaymentState>,
  isCurrent: () => boolean,
  openURL: (url: string) => Promise<unknown>,
): Promise<void> {
  function checkReview() {
    if (!isCurrent() || !canUseLightningFork(review)) throw new Error('Review this XBT invoice again.');
  }
  checkReview();
  await withInvoiceRoute(review.hash, async () => {
    await checkLimits(Number(review.sats));
    const state = await status();
    if (state !== 'not_found' && state !== 'failed') throw new Error('Check the existing Lightning payment before starting a swap.');
    checkReview();
    const service = markerService(review.hash);
    const saved = await Keychain.setGenericPassword('handoff', '1', {
      service,
      accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    if (!saved) throw new Error('Could not save the LightningFork handoff.');
    if (!isCurrent() || !canUseLightningFork(review)) {
      // The URL has never left this process, so canceling here can safely release the marker.
      await Keychain.resetGenericPassword({ service });
      throw new Error('Review this XBT invoice again.');
    }
    const invoice = readBridgeInvoice(review.invoice).invoice;
    try {
      await openURL(origin + '/swap?sendAsset=BTC&receiveAsset=LN&destination=' + encodeURIComponent(invoice));
    } catch {
      // External browser launch errors cannot prove the OS never delivered the URL.
      throw new Error('Could not confirm the browser opened. Check LightningFork history in the same browser.');
    }
  });
}
