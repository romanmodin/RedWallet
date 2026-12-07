import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { by, device, element, waitFor } from 'detox';
import { waitForId, waitForWalletsList } from './helperz';

const suite = process.env.REDWALLET_NONKYC_NATIVE === '1' ? describe : describe.skip;
const group = 'group.com.romanmodin.redwallet';
const quoteKey = 'xbtDisplayPrice.v1';

// Use the booted device's preferences daemon, as the app does on launch.
function simulatorDefaults(operation, key, ...args) {
  return execFileSync('xcrun', ['simctl', 'spawn', device.id, 'defaults', operation, group, key, ...args], { encoding: 'utf8' }).trim();
}

suite('Native NonKYC XBT pricing', () => {
  it('automatically replaces an archived USDC quote with an XBT/USDT market quote at startup', async () => {
    assert.equal(device.getPlatform(), 'ios');
    await device.uninstallApp();
    await device.installApp();
    const oldTime = Date.now() - 86400000;
    const oldQuote = {
      source: 'neoxex',
      currency: 'USDC',
      pricePerXbt: '199',
      updatedAt: oldTime,
      fetchedAt: oldTime,
    };
    simulatorDefaults('write', 'electrum_disabled', '-string', '1');
    simulatorDefaults('write', quoteKey, '-string', JSON.stringify(oldQuote));
    const seededQuote = JSON.parse(simulatorDefaults('read', quoteKey));
    assert.deepEqual(seededQuote, oldQuote, 'The simulator must hold the archived quote before startup');
    const launchTime = Date.now();
    await device.launchApp({
      newInstance: false,
      launchArgs: { electrum_disabled: '1' },
      permissions: { notifications: 'NO' },
    });
    await waitForWalletsList();
    await element(by.id('SettingsButton')).tap();
    await waitForId('XbtPriceSettings');
    await element(by.id('XbtPriceSettings')).tap();
    await waitFor(element(by.id('XbtPriceSource')))
      .toHaveText('Source: NonKYC')
      .withTimeout(20000);
    const { label } = await element(by.id('XbtPriceSavedQuote')).getAttributes();
    assert.match(label, /^1 XBT = (?:0|[1-9]\d*)(?:\.\d+)? USDT$/);
    assert(Number(label.split(' ')[3]) > 0);
    const savedQuote = JSON.parse(simulatorDefaults('read', quoteKey));
    assert.equal(savedQuote.source, 'nonkyc');
    assert.equal(savedQuote.pair, 'XBT_USDT');
    assert.equal(savedQuote.currency, 'USDT');
    assert.equal(label, `1 XBT = ${savedQuote.pricePerXbt} USDT`);
    assert(Number.isSafeInteger(savedQuote.fetchedAt) && savedQuote.fetchedAt >= launchTime);
    const directory = path.resolve('artifacts/nonkyc-price');
    fs.mkdirSync(directory, { recursive: true });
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
