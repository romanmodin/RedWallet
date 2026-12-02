import * as Keychain from 'react-native-keychain';

import { nativeBridgeRequest } from '../../blue_modules/lightning-bridge/http';
import {
  canUseLightningFork,
  openLightningFork,
  wasHandedToLightningFork,
  withInvoiceRoute,
} from '../../blue_modules/lightning-bridge/lightningfork';
import { forkReview, issuedAt } from './fixtures/lightningfork-invoice';

jest.mock('../../blue_modules/lightning-bridge/http', () => ({
  nativeBridgeRequest: jest.fn(),
}));

const url = 'https://lightningfork.com/v2/swap/submarine';
const open = jest.fn(async (_url: string) => {});
const status = jest.fn(async (): Promise<'not_found' | 'pending' | 'unknown' | 'settled' | 'failed'> => 'not_found');
const current = jest.fn(() => true);
const start = () => openLightningFork(forkReview, status, current, open);
const limits = (minimal: unknown, maximal: unknown) =>
  jest.mocked(nativeBridgeRequest).mockResolvedValue({
    ok: true,
    status: 200,
    url,
    text: async () => JSON.stringify({ BTC: { BTC: { limits: { minimal, maximal } } } }),
  });

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(issuedAt * 1000);
  jest.clearAllMocks();
  jest.requireMock('react-native-keychain').__mockKeychainHelpers.reset();
  current.mockReturnValue(true);
  status.mockResolvedValue('not_found');
  limits(10000, 2000000);
});
afterEach(() => jest.restoreAllMocks());

test('explicit browser handoff sends only a public GET until launch and blocks a second route for the invoice', async () => {
  expect(canUseLightningFork(forkReview)).toBe(true);
  expect(nativeBridgeRequest).not.toHaveBeenCalled();
  await start();
  expect(nativeBridgeRequest).toHaveBeenCalledTimes(1);
  expect(nativeBridgeRequest).toHaveBeenCalledWith(url, { method: 'GET' });
  expect(open).toHaveBeenCalledWith('https://lightningfork.com/swap?sendAsset=BTC&receiveAsset=LN&destination=' + forkReview.invoice);
  expect(await wasHandedToLightningFork(forkReview.hash)).toBe(true);
  expect(JSON.stringify(jest.mocked(Keychain.setGenericPassword).mock.calls)).not.toContain(forkReview.hash);
  expect(JSON.stringify(jest.mocked(Keychain.setGenericPassword).mock.calls)).not.toContain(forkReview.invoice);
  const direct = jest.fn();
  await expect(withInvoiceRoute(forkReview.hash, direct)).rejects.toThrow(/handed to LightningFork/);
  await expect(start()).rejects.toThrow(/handed to LightningFork/);
  expect(open).toHaveBeenCalledTimes(1);
  expect(direct).not.toHaveBeenCalled();
});

test.each([
  [600000, 900000],
  [10000, 600000],
])('accepts inclusive live bounds %i–%i', async (min, max) => {
  limits(min, max);
  status.mockResolvedValue('failed');
  await start();
  expect(open).toHaveBeenCalledTimes(1);
});

test.each([
  [600001, 900000],
  [10000, 599999],
  [600000, 20000],
  [0, 1000000],
  ['10000', 2000000],
  [10000, 600000.1],
])('rejects out-of-range or malformed limits %s–%s without sharing the invoice', async (min, max) => {
  limits(min, max);
  await expect(start()).rejects.toThrow(/LightningFork/);
  expect(open).not.toHaveBeenCalled();
  expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
});

test.each(['pending', 'unknown', 'settled'] as const)('rejects native payment in state %s', async state => {
  status.mockResolvedValue(state);
  await expect(start()).rejects.toThrow(/existing Lightning payment/);
  expect(open).not.toHaveBeenCalled();
});

test('rejects expired, unbound, offer and malformed reviews locally', async () => {
  for (const review of [
    { ...forkReview, sats: '600001' },
    { ...forkReview, hash: '00'.repeat(32) },
    { ...forkReview, bolt12Token: 'offer' },
    { ...forkReview, invoice: 'lno1' },
    { ...forkReview, invoice: forkReview.invoice.slice(0, -1) },
  ]) {
    expect(canUseLightningFork(review)).toBe(false);
  }
  jest.mocked(Date.now).mockReturnValue((issuedAt + 3600) * 1000);
  await expect(start()).rejects.toThrow(/Review/);
  expect(nativeBridgeRequest).not.toHaveBeenCalled();
});

test('losing focus, connectivity, or payment history fails before opening', async () => {
  current.mockReturnValueOnce(true).mockReturnValueOnce(false);
  await expect(start()).rejects.toThrow(/Review/);
  jest.mocked(nativeBridgeRequest).mockRejectedValueOnce(new Error('offline'));
  await expect(start()).rejects.toThrow(/offline/);
  status.mockRejectedValueOnce(new Error('unavailable'));
  await expect(start()).rejects.toThrow(/unavailable/);
  expect(open).not.toHaveBeenCalled();
  expect(await wasHandedToLightningFork(forkReview.hash)).toBe(false);
});

test('storage failure blocks launch and uncertain browser outcome retains the duplicate guard', async () => {
  jest.mocked(Keychain.setGenericPassword).mockResolvedValueOnce(false);
  await expect(start()).rejects.toThrow(/save/);
  expect(open).not.toHaveBeenCalled();
  open.mockRejectedValueOnce(new Error('OS error'));
  await expect(start()).rejects.toThrow(/history/);
  expect(await wasHandedToLightningFork(forkReview.hash)).toBe(true);
});

test('direct and external submissions cannot race on the same payment hash', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const direct = withInvoiceRoute(forkReview.hash, () => waiting);
  await expect(start()).rejects.toThrow(/already being handled/);
  release();
  await direct;
  expect(open).not.toHaveBeenCalled();
});
