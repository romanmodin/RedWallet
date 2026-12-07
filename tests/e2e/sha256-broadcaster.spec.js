import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { by, device, element, waitFor } from 'detox';
import { dismissAlertByText, enterMnemonicText, goBack, waitForId, waitForText, waitForWalletsList } from './helperz';
import account from '../fixtures/keystone3-btc-crypto-account.json';
import { startFixture } from '../native/sha256/loopback.cjs';

const suite = process.env.REDWALLET_SHA256_NATIVE === '1' ? describe : describe.skip;
const directory = path.resolve('artifacts/sha256-session');
const bundle = 'com.romanmodin.redwallet';
const visible = async (id, scroll) => {
  // With synchronization disabled, the destination screen can mount after the navigation tap returns.
  await waitForId(scroll);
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
      await waitForId('AddWalletButton');
      await element(by.id('AddWalletButton')).tap();
      await waitForId('ActivateBtcButton');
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
      await device.tap({ x: (await button.getAttributes()).frame.x + 15, y: (await button.getAttributes()).frame.y + 15 });
      await waitForText(unknown);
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
