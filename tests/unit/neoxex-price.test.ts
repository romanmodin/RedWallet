import { fetchNonkycPrice, NONKYC_PRICE_ENDPOINT } from '../../blue_modules/neoxex-price';

jest.mock('../../blue_modules/currency', () => ({ GROUP_IO_BLUEWALLET: 'group.com.romanmodin.redwallet' }));

const NOW = Date.parse('2026-09-28T18:32:19.000Z');
const TRADE = {
  symbol: 'XBT/USDT',
  primaryTicker: 'XBT',
  primaryAsset: '6a9ac7b05eba1fc0c907c964',
  secondaryAsset: '64367cb8fff6d79a1a316869',
  isActive: true,
  isPaused: false,
  lastPrice: '342.83',
  lastTradeAt: NOW - 60000,
};
const payload = () => ({ ...TRADE });

function response(body: unknown = payload(), status = 200, contentLength: string | null = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: jest.fn(() => contentLength) },
    text: jest.fn().mockResolvedValue(JSON.stringify(body)),
  };
}

describe('NonKYC XBT display quote', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('uses the verified Bitcoin BLAKE2b pair and preserves USDT identity and actual trade time', async () => {
    fetchMock.mockResolvedValue(response());
    await expect(fetchNonkycPrice()).resolves.toEqual({
      source: 'nonkyc',
      pair: 'XBT_USDT',
      pricePerXbt: '342.83',
      currency: 'USDT',
      updatedAt: TRADE.lastTradeAt,
      fetchedAt: NOW,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(NONKYC_PRICE_ENDPOINT, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(NONKYC_PRICE_ENDPOINT).toBe('https://api.nonkyc.io/api/v2/market/getbysymbol/XBT_USDT');
  });

  it('keeps an old trade old so a successful refresh cannot relabel it as fresh', async () => {
    const executedAt = '2026-09-20T00:00:00.000Z';
    fetchMock.mockResolvedValue(response({ ...TRADE, lastTradeAt: Date.parse(executedAt) }));
    const quote = await fetchNonkycPrice();
    expect(quote.updatedAt).toBe(Date.parse(executedAt));
    expect(quote.fetchedAt).toBe(NOW);
    expect(NOW - quote.updatedAt).toBeGreaterThan(15 * 60 * 1000);
  });

  it('preserves small numeric prices without scientific notation or rounding', async () => {
    fetchMock.mockResolvedValue(response({ ...TRADE, lastPrice: '0.00000001' }));
    expect((await fetchNonkycPrice()).pricePerXbt).toBe('0.00000001');
  });

  it.each([
    ['retired market', { ...TRADE, symbol: 'BTCB2/USDT', primaryTicker: 'BTCB2' }],
    ['wrong market', { ...TRADE, symbol: 'BTC/USDT' }],
    ['wrong quote', { ...TRADE, symbol: 'XBT/USDC' }],
    ['wrong asset', { ...TRADE, primaryTicker: 'BTC' }],
    ['wrong base ID', { ...TRADE, primaryAsset: TRADE.secondaryAsset }],
    ['wrong quote ID', { ...TRADE, secondaryAsset: TRADE.primaryAsset }],
    ['inactive', { ...TRADE, isActive: false }],
    ['paused', { ...TRADE, isPaused: true }],
    ['zero', { ...TRADE, lastPrice: '0' }],
    ['future', { ...TRADE, lastTradeAt: NOW + 60001 }],
    ['missing time', { ...TRADE, lastTradeAt: undefined }],
  ])('rejects %s with no fallback or retry', async (_label, data) => {
    fetchMock.mockResolvedValue(response(data));
    await expect(fetchNonkycPrice()).rejects.toThrow(/invalid XBT\/USDT/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['malformed JSON', '{'],
    ['nonfinite numeric price', JSON.stringify({ ...TRADE, lastPrice: 'Infinity' })],
    ['oversized decoded body', ' '.repeat(16_385)],
  ])('rejects %s', async (_label, body) => {
    const result = response();
    result.text.mockResolvedValue(body);
    fetchMock.mockResolvedValue(result);
    await expect(fetchNonkycPrice()).rejects.toThrow(/invalid|unavailable/);
  });

  it('rejects a declared oversized response before reading its body', async () => {
    const result = response(payload(), 200, '16385');
    fetchMock.mockResolvedValue(result);
    await expect(fetchNonkycPrice()).rejects.toThrow(/invalid/);
    expect(result.text).not.toHaveBeenCalled();
  });

  it.each([
    [429, /rate limit/],
    [503, /unavailable/],
  ])('rejects HTTP %i without retries', async (status, message) => {
    const result = response(payload(), status);
    fetchMock.mockResolvedValue(result);
    await expect(fetchNonkycPrice()).rejects.toThrow(message);
    expect(result.text).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports network failure without leaking the transport error or using another source', async () => {
    fetchMock.mockRejectedValue(new Error('private transport internals'));
    await expect(fetchNonkycPrice()).rejects.toThrow('NonKYC price is unavailable. Try refreshing later.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['headers', 'body'])('aborts stalled %s and rejects at the full-request 10-second deadline', async stage => {
    // Leave the React Native Promise scheduler running while controlling only this deadline.
    const realSetTimeout = globalThis.setTimeout;
    let onDeadline!: () => void;
    const timer = jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay === 10_000) {
        onDeadline = callback as () => void;
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(callback, delay, ...args);
    });
    const pending = new Promise<never>(() => {});
    let readBody: jest.Mock | undefined;
    if (stage === 'headers') {
      fetchMock.mockReturnValue(pending);
    } else {
      const result = response();
      result.text.mockReturnValue(pending);
      readBody = result.text;
      fetchMock.mockResolvedValue(result);
    }
    const quotePromise = fetchNonkycPrice();
    await Promise.resolve();
    if (stage === 'body') expect(readBody).toHaveBeenCalledTimes(1);
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 10_000);
    onDeadline();
    await expect(quotePromise).rejects.toThrow(/timed out/);
    expect(signal.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
