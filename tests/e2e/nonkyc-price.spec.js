import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { by, device, element, waitFor } from 'detox';
import { waitForId, waitForWalletsList } from './helperz';

const suite = process.env.REDWALLET_NONKYC_NATIVE === '1' ? describe : describe.skip;
const bundle = 'com.romanmodin.redwallet';
const group = 'group.' + bundle;

suite('Native NonKYC XBT pricing', () => {
  it('automatically replaces an archived USDC quote with an XBT/USDT market quote at startup', async () => {
    assert.equal(device.getPlatform(), 'ios');
    await device.uninstallApp();
    await device.installApp();
    const container = execFileSync('xcrun', ['simctl', 'get_app_container', device.id, bundle, group], { encoding: 'utf8' }).trim();
    const preferences = path.join(container, 'Library/Preferences');
    fs.mkdirSync(preferences, { recursive: true });
    const domain = path.join(preferences, group);
    const oldTime = Date.now() - 86400000;
    const oldQuote = {
      source: 'neoxex',
      currency: 'USDC',
      pricePerXbt: '199',
      updatedAt: oldTime,
      fetchedAt: oldTime,
    };
    execFileSync('defaults', ['write', domain, 'electrum_disabled', '-string', '1']);
    execFileSync('defaults', ['write', domain, 'xbtDisplayPrice.v1', '-string', JSON.stringify(oldQuote)]);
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
    const directory = path.resolve('artifacts/nonkyc-price');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'receipt.json'),
      JSON.stringify(
        {
          source: execFileSync('git', ['rev-parse', 'HEAD'], {
            encoding: 'utf8',
          }).trim(),
          priorSource: 'neoxex',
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
