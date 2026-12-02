import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { by, device, element, waitFor } from 'detox';
import {
  dismissAlertByText,
  enterMnemonicText,
  goBack,
  tapAndTapAgainIfElementIsNotVisible,
  waitForId,
  waitForText,
  waitForWalletsList,
} from './helperz';
import account from '../fixtures/keystone3-btc-crypto-account.json';
import { startFixture } from '../native/sha256/loopback.cjs';

const suite = process.env.REDWALLET_SHA256_NATIVE === '1' ? describe : describe.skip;
const directory = path.resolve('artifacts/sha256-session');
const bundle = 'com.romanmodin.redwallet';
const visible = async (id, scroll) => {
  // Navigation is asynchronous while Detox synchronization is disabled.
  await waitFor(element(by.id(scroll))).toExist().withTimeout(30000);
  await waitFor(element(by.id(id)))
    .toBeVisible()
    .whileElement(by.id(scroll))
    .scroll(180, 'down');
};
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', timeout: 30000 }).trim();

async function waitForTip(fixture, start) {
  const deadline = Date.now() + 30000;
  while (!fixture.events.slice(start).some(e => e.method === 'blockchain.headers.subscribe')) {
    if (Date.now() > deadline) throw new Error('No SHA-256 session tip observed on loopback');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

suite('Native SHA-256 watch-only broadcaster', () => {
  it('rechecks the replacement socket, acknowledges matching bytes once, and locks Send after a lost reply', async () => {
    assert.equal(device.getPlatform(), 'ios');
    const fixture = await startFixture();
    const receipt = {
      source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      txid: fixture.txid,
      driverSha256: createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
      events: fixture.events,
    };
    fs.mkdirSync(directory, { recursive: true });
    try {
      await device.clearKeychain();
      await device.uninstallApp();
      await device.installApp();
      // Provision the disposable simulator before first launch so normal wallet code only sees the loopback server.
      const data = simctl('get_app_container', device.id, bundle, 'data');
      const storage = path.join(data, 'Library/Application Support', bundle, 'RCTAsyncLocalStorage_V1');
      fs.mkdirSync(storage, { recursive: true });
      fs.writeFileSync(
        path.join(storage, 'manifest.json'),
        JSON.stringify({
          'redwallet.btcElectrumServer.v1': JSON.stringify({ host: '127.0.0.1', tcp: fixture.port }),
        }),
        { flag: 'wx' },
      );
      const group = 'group.' + bundle;
      const preferences = path.join(simctl('get_app_container', device.id, bundle, group), 'Library/Preferences');
      fs.mkdirSync(preferences, { recursive: true });
      execFileSync('/usr/bin/defaults', ['write', path.join(preferences, group), 'electrum_disabled', '-string', '1']);
      await device.launchApp({ newInstance: false, launchArgs: { electrum_disabled: '1' }, permissions: { notifications: 'NO' } });
      await device.disableSynchronization();
      await waitForWalletsList();
      await tapAndTapAgainIfElementIsNotVisible('CreateAWallet', 'ImportWallet');
      await element(by.id('ActivateBtcButton')).tap();
      await waitForText('SHA-256 · Native SegWit (BIP84)');
      await element(by.id('ImportWallet')).tap();
      await waitForId('MnemonicInput');
      await enterMnemonicText('[73c5da0a/84h/0h/0h]' + account.accounts[0].xpub);
      await element(by.id('DoImport')).tap();
      await waitForText('Your wallet has been successfully imported.');
      assert(await dismissAlertByText('OK', 15000, false));
      await waitForWalletsList();
      await element(by.id('SettingsButton')).tap();
      await visible('Tools', 'SettingsRoot');
      await element(by.id('Tools')).tap();
      await visible('Sha256Broadcast', 'SettingsToolsRoot');
      const start = fixture.events.length;
      await element(by.id('Sha256Broadcast')).tap();
      await waitForId('TxHex');
      await waitForTip(fixture, start);
      await element(by.id('TxHex')).replaceText(fixture.hex);
      fixture.interruptTip();
      await element(by.id('BroadcastButton')).tap();
      await waitForText(fixture.txid, 45000);
      const first = fixture.events.findIndex(e => e.outcome === 'dropped-tip');
      const submitted = fixture.events.findIndex(e => e.outcome === 'acknowledged');
      assert(first >= start && submitted > first, 'Missing stale tip or matching acknowledgement');
      const connection = fixture.events[submitted].connection;
      assert.notEqual(connection, fixture.events[first].connection);
      const methods = fixture.events
        .slice(first + 1, submitted)
        .filter(e => e.connection === connection)
        .map(e => e.method);
      assert(
        methods.indexOf('blockchain.block.header') >= 0 &&
          methods.indexOf('blockchain.headers.subscribe') > methods.indexOf('blockchain.block.header'),
      );
      assert.equal(fixture.events.filter(e => e.method === 'blockchain.transaction.broadcast').length, 1);
      fs.copyFileSync(await device.takeScreenshot('sha256-native-ack'), path.join(directory, 'ack.png'));
      await goBack();
      await visible('Sha256Broadcast', 'SettingsToolsRoot');
      await element(by.id('Sha256Broadcast')).tap();
      await waitForId('TxHex');
      await element(by.id('TxHex')).replaceText(fixture.hex);
      fixture.loseReply();
      await element(by.id('BroadcastButton')).tap();
      assert(await dismissAlertByText('OK', 45000, false));
      const unknown = 'SHA-256 submission status is unknown. Return to the wallet and check transaction history before trying again.';
      await waitForText(unknown);
      // A touch on the disabled React Native control must leave the outcome visible and submit no further bytes.
      const button = element(by.id('BroadcastButton'));
      const { activationPoint } = await button.getAttributes();
      // Deliver a native touch at the button's center using the attached app driver.
      // A system-wide tap starts a separate XCTest runner and can stall before delivery.
      await button.tap(activationPoint);
      const afterTap = fixture.events.length;
      // A delayed retry must have time to reconnect before the final count is observed.
      await waitForTip(fixture, afterTap);
      const firstNewTip = fixture.events.length;
      await waitForTip(fixture, firstNewTip);
      await waitForText(unknown);
      receipt.postTapTipChecks = fixture.events.slice(afterTap).filter(event => event.method === 'blockchain.headers.subscribe').length;
      assert(receipt.postTapTipChecks >= 2);
      assert.deepEqual(
        fixture.events.filter(e => e.method === 'blockchain.transaction.broadcast').map(e => e.outcome),
        ['acknowledged', 'dropped-reply'],
      );
      fs.copyFileSync(await device.takeScreenshot('sha256-native-unknown'), path.join(directory, 'unknown.png'));
      receipt.passed = true;
    } finally {
      fs.writeFileSync(path.join(directory, 'receipt.json'), JSON.stringify(receipt, null, 2));
      await fixture.close();
    }
  });
});
