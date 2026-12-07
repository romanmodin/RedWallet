import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { by, device, element, waitFor } from 'detox';
import { waitForId, waitForWalletsList } from './helperz';

const suite = process.env.REDWALLET_NONKYC_NATIVE === '1' ? describe : describe.skip;
const bundle = 'com.romanmodin.redwallet';

suite('Native NonKYC XBT pricing', () => {
  it('automatically replaces an archived USDC quote with an XBT/USDT market quote at startup', async () => {
    assert.equal(device.getPlatform(), 'ios');
    await device.uninstallApp();
    await device.installApp();
    const data = execFileSync('xcrun', ['simctl', 'get_app_container', device.id, bundle, 'data'], { encoding: 'utf8' }).trim();
    const readSnapshot = mode => JSON.parse(fs.readFileSync(path.join(data, 'tmp', `price-fixture-${mode}.json`), 'utf8'));
    const directory = path.resolve('artifacts/nonkyc-price');
    fs.mkdirSync(directory, { recursive: true });
    const launchTime = Date.now();
    await device.launchApp({
      newInstance: true,
      launchArgs: { electrum_disabled: '1', redwalletPriceFixture: 'seed' },
      permissions: { notifications: 'NO' },
    });
    await waitForWalletsList();
    const seededQuote = readSnapshot('seed');
    assert.deepEqual(seededQuote, {
      source: 'neoxex',
      currency: 'USDC',
      pricePerXbt: '199',
      updatedAt: 1700000000000,
      fetchedAt: 1700000000000,
    });
    fs.writeFileSync(path.join(directory, 'seed.json'), JSON.stringify(seededQuote));
    await element(by.id('SettingsButton')).tap();
    await waitForId('XbtPriceSettings');
    await element(by.id('XbtPriceSettings')).tap();
    await waitFor(element(by.id('XbtPriceSource')))
      .toHaveText('Source: NonKYC')
      .withTimeout(20000);
    const { label } = await element(by.id('XbtPriceSavedQuote')).getAttributes();
    assert.match(label, /^1 XBT = (?:0|[1-9]\d*)(?:\.\d+)? USDT$/);
    assert(Number(label.split(' ')[3]) > 0);
    // Read from the app's suite in a fresh process, before its next automatic refresh.
    await device.launchApp({
      newInstance: true,
      launchArgs: { electrum_disabled: '1', redwalletPriceFixture: 'read' },
    });
    const savedQuote = readSnapshot('read');
    assert.equal(savedQuote.source, 'nonkyc');
    assert.equal(savedQuote.pair, 'XBT_USDT');
    assert.equal(savedQuote.currency, 'USDT');
    assert.equal(label, `1 XBT = ${savedQuote.pricePerXbt} USDT`);
    assert(Number.isSafeInteger(savedQuote.fetchedAt) && savedQuote.fetchedAt >= launchTime);
    fs.writeFileSync(
      path.join(directory, 'receipt.json'),
      JSON.stringify(
        {
          source: execFileSync('git', ['rev-parse', 'HEAD'], {
            encoding: 'utf8',
          }).trim(),
          priorSource: seededQuote.source,
          savedQuote,
          observedSource: 'NonKYC',
          displayedQuote: label,
          observedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
  });
});
