/**
 * Actual iOS app/socket/clipboard/UI qualification, simulated external signer.
 * Requires a deliberately overlaid simulator-only binary and disposable nodes.
 * Does NOT qualify camera optics, physical Keystone or independent explorers.
 */
import assert from 'assert';
import { execFile, execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { promisify } from 'util';
import * as bitcoin from 'bitcoinjs-lib';
import { CryptoPSBT } from '@keystonehq/bc-ur-registry';
import BIP32Factory from 'bip32';
import ecc from '../../blue_modules/noble_ecc';
import { createHardwareSigningFixture } from '../../class/hardware/offline-signing';
import { captureRenderedPsbt } from '../native/capture-rendered-psbt';
import { by, device, element, expect as nativeExpect, waitFor } from 'detox';
import {
  dismissAlertByText,
  enterMnemonicText,
  getSwitchValue,
  goBack,
  setCustomFeeRate,
  sleep,
  waitForId,
  waitForKeyboardToClose,
  waitForText,
  waitForWalletsList,
  waitForSwitchValue,
} from './lifecycle-helperz';
import { launchNativeClean } from './launch-native-clean';
import { StandardHardwareNativeFixture, PUBLIC_WATCH_ACCOUNT, PUBLIC_RECIPIENT } from '../native/standard-hardware-fixture';
import english from '../../loc/en.json';
import keystone from '../fixtures/keystone3-btc-crypto-account.json';
import { XBT_ELECTRUM_PRESETS } from '../../class/xbt/electrum-presets';
import { runWithNativeReceipt } from '../native/native-test-receipt';
import { settleIosHostKeyboard } from './tls-host-keyboard';
import { tapAfterTransition } from '../native/tap-after-transition';
import { eventually } from '../native/knots-fulcrum-harness';

const enabled = process.env.REDWALLET_STANDARD_NATIVE === '1';
const suite = enabled ? describe : describe.skip;
const standardScope = process.env.REDWALLET_SIGNING_SCOPE === 'standard';
const publicProtected = process.env.REDWALLET_PUBLIC_PROTECTED_HARDWARE === 'enabled';
const artifacts = path.resolve('artifacts/standard-hardware-native');
const step = (label: string) => console.info('[standard-native] ' + label);
// Keep the expected diagnostics independent of the production error class.
const invalidProofMessage =
  'Coin separation could not be verified [INVALID_PROOF]: coin separation evidence is invalid. Standard signing is blocked. Stage: EVIDENCE_CHECK.';
const invalidResponseMessage =
  'Coin separation could not be verified [INVALID_PROOF]: coin separation evidence is invalid. Standard signing is blocked. Stage: EXPLORER_RESPONSE.';
const deadlineMessage =
  'Coin separation could not be verified [DEADLINE]: the evidence request was canceled or the search exceeded its time limit. Standard signing is blocked.';
const hostField = (value = XBT_ELECTRUM_PRESETS[0].host) =>
  element(by.type('RCTUITextField').and((by as typeof by & { value(text: string): ReturnType<typeof by.id> }).value(value)));
async function visible(id: string, scroll: string) {
  const target = id === 'HostInput' ? hostField() : element(by.id(id));
  await waitFor(target).toExist().withTimeout(30000);
  await waitFor(target).toBeVisible().whileElement(by.id(scroll)).scroll(150, 'down', 0.95, 0.5);
}
async function text(id: string): Promise<string> {
  const a = (await element(by.id(id)).getAttributes()) as unknown as Record<string, unknown>;
  for (const key of ['text', 'value', 'label']) if (typeof a[key] === 'string') return a[key] as string;
  throw new Error('Missing native text ' + id);
}
const runSimctl = promisify(execFile);

async function copyUnsignedRequest() {
  await visible('CopyUnsignedPsbtButton', 'PsbtWithHardwareScrollView');
  // A previous send may have left a valid but stale PSBT on the simulator clipboard.
  execFileSync('xcrun', ['simctl', 'pbcopy', device.id], { input: 'waiting for this signing request', timeout: 5000 });
  await element(by.id('CopyUnsignedPsbtButton')).tap();
  let encoded = '';
  await eventually(async () => {
    const { stdout } = await runSimctl('xcrun', ['simctl', 'pbpaste', device.id], { encoding: 'utf8', timeout: 3000 });
    encoded = stdout.trim();
    return Buffer.from(encoded, 'base64').subarray(0, 5).equals(Buffer.from('70736274ff', 'hex'));
  }, 10000);
  return bitcoin.Psbt.fromBase64(encoded);
}

async function confirmDialog(title: string, accept: boolean) {
  await waitForText(title, 15000);
  assert.equal(await dismissAlertByText(accept ? english._.yes : english._.cancel, 15000, false), true);
}
async function openSettings() {
  await waitForId('WalletDetails');
  await element(by.id('WalletDetails')).tap();
  await visible('XbtStandardHardwareSwitch', 'WalletDetailsScroll');
}
async function prepare() {
  await waitForId('CreateTransactionButton');
  await tapAfterTransition(() => element(by.id('CreateTransactionButton')).tap());
  await confirmDialog('Confirm XBT payment', true);
}

function qrParts(value: bitcoin.Psbt) {
  const encoder = new CryptoPSBT(Buffer.from(value.toBuffer())).toUREncoder(175);
  return Array.from({ length: encoder.fragmentsLength }, () => encoder.nextPart().toUpperCase());
}

async function injectFragment(part: string) {
  await waitForId('ScanQrBackdoorButton');
  for (let i = 0; i < 6; i++) await element(by.id('ScanQrBackdoorButton')).tap();
  await waitForId('scanQrBackdoorInput');
  await element(by.id('scanQrBackdoorInput')).replaceText(part);
  // Confirm native text preservation before testing scanner/parser behavior.
  await nativeExpect(element(by.id('scanQrBackdoorInput'))).toHaveText(part);
  await element(by.id('scanQrBackdoorOkButton')).tap();
  // Popped scanners can remain mounted; run 48922258707 reached the
  // imported-account screen while this hidden element still existed.
  // Subsequent assertions verify the destination and imported result.
  await waitFor(element(by.id('scanQrBackdoorInput')))
    .not.toBeVisible()
    .withTimeout(10000);
}

async function startFixtureSend() {
  await waitForId('SendButton');
  await element(by.id('SendButton')).tap();
  await waitForId('AddressInput');
  await element(by.id('AddressInput')).typeText(PUBLIC_RECIPIENT + '\n');
  await waitForKeyboardToClose();
  await element(by.id('BitcoinAmountInput')).replaceText('0.001\n');
  await waitForKeyboardToClose();
  await setCustomFeeRate(2);
}

async function exerciseOneSend(fixture: StandardHardwareNativeFixture, observed: Record<string, unknown>) {
  // Start from the imported account defaults. No protected-mode or hardware-support toggle.
  fixture.proof = 'unavailable';
  await waitForId('WalletDetails');
  await element(by.id('WalletDetails')).tap();
  await visible('XbtExternalSignerSwitch', 'WalletDetailsScroll');
  await waitForSwitchValue('XbtExternalSignerSwitch', false);
  if (publicProtected) {
    await visible('XbtStandardHardwareSwitch', 'WalletDetailsScroll');
    await waitForSwitchValue('XbtStandardHardwareSwitch', false);
    await visible('XbtUnifiedHardwareSwitch', 'WalletDetailsScroll');
    await waitForSwitchValue('XbtUnifiedHardwareSwitch', true);
    observed.defaultUnifiedSwitchesVerified = true;
  } else {
    await nativeExpect(element(by.id('XbtStandardHardwareSwitch'))).not.toExist();
    await nativeExpect(element(by.id('XbtUnifiedHardwareSwitch'))).not.toExist();
  }
  observed.freshAccountHardwareSigningOff = true;
  await goBack();
  await startFixtureSend();
  const proofReads = fixture.explorerRequests.length;
  const once = element(by.id('SkipReplayCheckOnce'));
  const next = element(by.id('CreateTransactionButton'));
  const confirmOnce = 'Disable XBT-only protection for this send?';
  await waitFor(once).toBeVisible().withTimeout(15000);
  copyFileSync(await device.takeScreenshot('one-send-control'), path.join(artifacts, 'one-send-control.png'));
  await tapAfterTransition(() => once.tap());
  await nativeExpect(element(by.id('PSBTHex'))).not.toExist();
  await tapAfterTransition(() => next.tap());
  await confirmDialog(confirmOnce, false);
  await waitForId('SkipReplayCheckOnce');
  await nativeExpect(element(by.id('PSBTHex'))).not.toExist();
  assert.deepEqual(fixture.transport.broadcasts, []);
  observed.oneSendCancelled = true;

  await tapAfterTransition(() => once.tap());
  await tapAfterTransition(() => next.tap());
  await confirmDialog(confirmOnce, true);
  await waitForId('StandardHardwareSigningNotice', 60000);
  await waitForText('XBT-only protection is off for this send. This payment could also be replayed on the SHA-256 chain.');
  const request = await copyUnsignedRequest();
  const signed = fixture.signLargerStandard(request);
  observed.ordinaryRequestSighashes = request.data.inputs.map(input => input.sighashType);

  await element(by.id('PsbtWithHardwareScrollView')).scrollTo('top');
  await visible('PsbtTxScanButton', 'PsbtWithHardwareScrollView');
  await element(by.id('PsbtTxScanButton')).tap();
  const parts = qrParts(signed);
  assert(parts.length > 1);
  for (const part of parts.reverse()) await injectFragment(part);
  await waitForId('SignedTransactionHex', 60000);
  const returned = await text('SignedTransactionHex');
  const expected = signed.clone().finalizeAllInputs().extractTransaction();
  assert.equal(returned, expected.toHex());
  assert.equal(expected.ins[0].witness[0].at(-1), bitcoin.Transaction.SIGHASH_ALL);
  assert.equal(fixture.explorerRequests.length, proofReads);
  assert.deepEqual(fixture.transport.broadcasts, []);
  observed.standardSignatureReturned = true;
  await visible('PsbtWithHardwareWalletBroadcastTransactionButton', 'SignedTransactionScroll');
  try {
    await element(by.id('PsbtWithHardwareWalletBroadcastTransactionButton')).tap();
    await waitForId('SendSuccessDone', 60000);
  } finally {
    observed.broadcastCount = fixture.transport.broadcasts.length;
    observed.oneSendExplorerReads = fixture.explorerRequests.length - proofReads;
    observed.returnedBytesMatched = returned === expected.toHex();
  }
  assert.deepEqual(fixture.transport.broadcasts, [returned]);
  assert((await fixture.knots.rpc('getrawmempool')).includes(expected.getId()));
  assert.equal(fixture.explorerRequests.length, proofReads);
  observed.disposableXbtMempoolTxid = expected.getId();
  copyFileSync(await device.takeScreenshot('one-send-success'), path.join(artifacts, 'one-send-success.png'));

  // Start a new send from the normal wallet screen after the completed payment.
  await tapAfterTransition(() => element(by.id('SendSuccessDone')).tap());
  await waitForId('WalletTransactionsList');
  await element(by.id('WalletTransactionsList')).swipe('down', 'slow', 0.75, 0.5, 0.3);
  await startFixtureSend();
  await tapAfterTransition(() => next.tap());
  await confirmDialog('Use XBT Unified signing?', true);
  await waitForId('TextHelperForPSBT', 60000);
  await nativeExpect(element(by.id('StandardHardwareSigningNotice'))).not.toExist();
  const protectedRequest = await copyUnsignedRequest();
  assert(protectedRequest.inputCount > 0 && protectedRequest.data.inputs.every(input => input.sighashType === 0x21));
  assert(protectedRequest.txOutputs.some(out => out.address === PUBLIC_RECIPIENT && out.value === 100000n));
  assert.deepEqual(fixture.transport.broadcasts, [returned]);
  observed.nextSendSighashes = protectedRequest.data.inputs.map(input => input.sighashType);
  observed.nextSendProtectionRestored = true;
}

async function exerciseOfflineTool(fixture: StandardHardwareNativeFixture, observed: Record<string, unknown>) {
  step('checking offline signing through rendered QR pixels and returned fragments');
  await visible('Tools', 'SettingsRoot');
  await element(by.id('Tools')).tap();
  await waitForId('HardwareSigningCheckTool');
  await element(by.id('HardwareSigningCheckTool')).tap();
  await waitForId('HardwareCheckScanAccount');
  // Disposable public vector only, held by the host and never imported as a seed.
  const offlineMaster = BIP32Factory(ecc).fromSeed(Buffer.alloc(32, 1));
  const offlinePath = "m/84'/0'/0'";
  const offlineNode = offlineMaster.derivePath(offlinePath);
  const offlineAccount = {
    fingerprint: Buffer.from(offlineMaster.fingerprint).toString('hex'),
    accountPath: offlinePath,
    xpub: offlineNode.neutered().toBase58(),
  };
  await element(by.id('HardwareCheckScanAccount')).tap();
  await injectFragment(JSON.stringify(offlineAccount));
  observed.offlineAccountInputExact = true;
  await nativeExpect(element(by.id('HardwareCheckError'))).not.toExist();
  await visible('HardwareCheckShowRequest', 'HardwareSigningCheck');
  await element(by.id('HardwareCheckShowRequest')).tap();
  // The noninteractive wrapper reports invisible even with its entire QR
  // on screen (run 44005700815). Judge visibility by decoding actual pixels,
  // not the wrapper's hit-testing/visibility heuristic.
  await waitFor(element(by.id('HardwareCheckRequest')))
    .toExist()
    .withTimeout(30000);
  await element(by.id('HardwareSigningCheck')).scrollTo('bottom');
  const rendered = await captureRenderedPsbt(name => device.takeScreenshot(name), {
    showControls: async () => {
      // The controls mount below the QR inside the same ScrollView, so they
      // are off-screen until the content grows and the view is scrolled again.
      await element(by.id('DynamicCode')).tap();
      const toggle = element(by.id('DynamicQRStopStart'));
      let toggleVisible = false;
      await eventually(async () => {
        const attrs = (await toggle.getAttributes()) as { label?: string; visible?: boolean };
        toggleVisible = attrs.visible === true;
        return attrs.label === english.send.dynamic_stop;
      });
      if (!toggleVisible) {
        await waitFor(toggle).toBeVisible().whileElement(by.id('HardwareSigningCheck')).scroll(150, 'down', 0.95, 0.5);
      }
    },
    stop: async () => {
      // Tap Stop exactly once, then confirm the button now reads "Start".
      await element(by.id('DynamicQRStopStart')).tap();
      await waitFor(element(by.text('Start')))
        .toExist()
        .withTimeout(5000);
    },
    next: async () => {
      await element(by.id('DynamicQRNext')).tap();
    },
    label: async () => {
      const attrs = (await element(by.id('DynamicQRFragmentLabel')).getAttributes()) as { text?: string; label?: string };
      return attrs.text ?? attrs.label ?? '';
    },
  });
  assert.equal(rendered.psbt.toHex(), createHardwareSigningFixture(offlineAccount, 'send').request.toHex());
  assert.equal(rendered.psbt.inputCount, 3);
  observed.offlineQrPixelDecode = true;
  observed.offlineQrScreenshotCount = rendered.images;
  // An unsigned return must show failure before the real signature is tried.
  await visible('HardwareCheckScanSignature', 'HardwareSigningCheck');
  await element(by.id('HardwareCheckScanSignature')).tap();
  await injectFragment(rendered.psbt.toBase64());
  await waitForId('HardwareCheckFailed');
  await nativeExpect(element(by.id('HardwareCheckPassed'))).not.toExist();
  observed.offlineUnsignedReturnRejected = true;
  const offlineSigned = rendered.psbt.clone();
  offlineSigned.txInputs.forEach((_, index) => offlineSigned.signInput(index, offlineNode.derive(0).derive(index)));
  const offlineEncoder = new CryptoPSBT(Buffer.from(offlineSigned.toBuffer())).toUREncoder(175);
  const offlineParts = Array.from({ length: offlineEncoder.fragmentsLength }, () => offlineEncoder.nextPart().toUpperCase());
  await visible('HardwareCheckScanSignature', 'HardwareSigningCheck');
  await element(by.id('HardwareCheckScanSignature')).tap();
  for (const part of offlineParts.reverse()) await injectFragment(part);
  await waitForId('HardwareCheckPassed');
  await nativeExpect(element(by.id('HardwareCheckFailed'))).not.toExist();
  assert.deepEqual(fixture.transport.broadcasts, []);
  observed.offlineSigningCheckPassed = true;
  observed.offlineInputsSigned = offlineSigned.inputCount;
  await goBack();
  await goBack();
  await waitForId('SettingsRoot');
}

suite('Standard hardware iOS qualification', () => {
  const qualify = async (oneSendOnly: boolean) => {
    assert.equal(device.getPlatform(), 'ios');
    const bin = process.env.REDWALLET_BACKEND_BIN;
    assert(bin && path.isAbsolute(bin), 'Explicit disposable backend directory required');
    const fixture = new StandardHardwareNativeFixture();
    const observed: Record<string, unknown> = {};
    mkdirSync(artifacts, { recursive: true });
    await runWithNativeReceipt({
      run: async () => {
        step('starting isolated shared-history chains');
        await fixture.start({
          core: path.join(bin, 'core-bitcoind'),
          knots: path.join(bin, 'bitcoind'),
          fulcrum: path.join(bin, 'Fulcrum'),
        });
        await device.clearKeychain();
        // clearKeychain can remove the fixture CA; install only into this simulator.
        execFileSync('xcrun', ['simctl', 'keychain', device.id, 'add-root-cert', path.resolve('tests/fixtures/tls/ca.pem')]);
        await launchNativeClean(device, {
          permissions: { notifications: 'NO', camera: 'YES' },
        });
        await device.disableSynchronization();
        const app = execFileSync('xcrun', ['simctl', 'get_app_container', device.id, 'com.romanmodin.redwallet', 'app'], {
          encoding: 'utf8',
        }).trim();
        const built = (key: string) =>
          execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :' + key, path.join(app, 'Info.plist')], { encoding: 'utf8' }).trim();
        observed.installedScope = built('RedWalletKeystoneScope');
        observed.installedPublicProtectedHardware = built('RedWalletPublicProtectedHardware');
        observed.installedSource = built('RedWalletQualificationSource');
        assert.equal(observed.installedPublicProtectedHardware, publicProtected ? 'enabled' : 'disabled');
        assert(!publicProtected || standardScope, 'Public protected qualification requires standard distribution');
        assert.equal(observed.installedScope, standardScope ? 'standard' : 'internal-testing');
        assert.equal(observed.installedSource, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
        step('configuring real native TLS');
        await waitForWalletsList();
        await element(by.id('SettingsButton')).tap();
        await sleep(12000);
        await waitForId('SettingsRoot');
        if (!oneSendOnly) await exerciseOfflineTool(fixture, observed);
        await visible('NetworkSettings', 'SettingsRoot');
        await element(by.id('NetworkSettings')).tap();
        await waitForId('ElectrumSettings');
        await element(by.id('ElectrumSettings')).tap();
        await waitForId('ElectrumConnectionEnabledSwitch');
        if (await getSwitchValue('ElectrumConnectionEnabledSwitch')) await element(by.id('ElectrumConnectionEnabledSwitch')).tap();
        // iOS omits the host's testID; match the observed default native value.
        await visible('HostInput', 'ElectrumSettingsScrollView');
        await hostField().replaceText('127.0.0.1');
        await settleIosHostKeyboard({ device, element, by, waitFor }, '127.0.0.1');
        await visible('PortInput', 'ElectrumSettingsScrollView');
        await element(by.id('PortInput')).replaceText(String(fixture.transport.port));
        await visible('SSLPortInput', 'ElectrumSettingsScrollView');
        if (!(await getSwitchValue('SSLPortInput'))) await element(by.id('SSLPortInput')).tap();
        await visible('TlsCaInput', 'ElectrumSettingsScrollView');
        await element(by.id('TlsCaInput')).replaceText(fixture.transport.ca);
        await element(by.id('TlsCaInput')).tapReturnKey();
        await element(by.id('ElectrumSettingsScrollView')).scrollTo('bottom', 0.95, 0.5);
        await visible('Save', 'ElectrumSettingsScrollView');
        await element(by.id('Save')).tap();
        await waitForText(
          'Your changes have been saved successfully. Restarting RedWallet may be required for the changes to take effect.',
        );
        assert.equal(await dismissAlertByText('OK', 15000, false), true);
        // Wait for the dismissed alert to stop intercepting the underlying form.
        await eventually(async () => {
          await hostField('127.0.0.1').tap();
          return true;
        }, 15000);
        await settleIosHostKeyboard({ device, element, by, waitFor }, '127.0.0.1');
        await goBack();
        await goBack();
        await goBack();

        step('importing public account only');
        await waitForWalletsList();
        await waitForId('CreateAWallet');
        await element(by.id('CreateAWallet')).tap();
        await waitForId('ImportWallet');
        await element(by.id('ImportWallet')).tap();
        await waitForId('MnemonicInput');
        // The origin and public account are the published Keystone 3 firmware vector.
        const nativeSegwit = keystone.accounts.find(item => item.path === "m/84'/0'/0'")!;
        assert.equal(PUBLIC_WATCH_ACCOUNT, '[' + keystone.masterFingerprint.toLowerCase() + '/84h/0h/0h]' + nativeSegwit.xpub);
        await enterMnemonicText(PUBLIC_WATCH_ACCOUNT);
        await element(by.id('DoImport')).tap();
        await waitForText(
          'Your wallet has been successfully imported. WARNING: This is a watch-only wallet, you can NOT spend from it.',
          90000,
        );
        assert.equal(await dismissAlertByText('OK', 15000, false), true);
        await waitForId('Imported Watch-only', 60000);
        await element(by.id('Imported Watch-only')).tap();
        await waitForId('WalletBalance', 60000);
        await waitFor(element(by.id('WalletBalance')))
          .toHaveText('0.02999')
          .withTimeout(90000);
        assert(fixture.transport.checkpointRequests > 0);
        assert((fixture.transport.counts['blockchain.scripthash.get_history'] || 0) > 0);
        assert(fixture.transport.tlsConnections > 0);

        if (oneSendOnly) {
          await exerciseOneSend(fixture, observed);
          return;
        }
        step('checking opt-in cancellation and persistence');
        await openSettings();
        await waitForSwitchValue('XbtStandardHardwareSwitch', false);
        await waitForSwitchValue('XbtUnifiedHardwareSwitch', true);
        await tapAfterTransition(() => element(by.id('XbtStandardHardwareSwitch')).tap());
        await confirmDialog('Standard hardware signing', false);
        await waitForSwitchValue('XbtStandardHardwareSwitch', false);
        await waitForSwitchValue('XbtUnifiedHardwareSwitch', true);
        observed.standardOptInCancellationVerified = true;
        await tapAfterTransition(() => element(by.id('XbtStandardHardwareSwitch')).tap());
        await confirmDialog('Standard hardware signing', true);
        await waitForSwitchValue('XbtStandardHardwareSwitch', true);
        await waitForSwitchValue('XbtUnifiedHardwareSwitch', false);
        observed.mutuallyExclusiveSwitchesVerified = true;
        await element(by.id('WalletDetailsScroll')).scrollTo('top');
        await visible('XbtExternalSignerSwitch', 'WalletDetailsScroll');
        await waitForSwitchValue('XbtExternalSignerSwitch', false);
        await element(by.id('XbtExternalSignerSwitch')).tap();
        await confirmDialog('Enable XBT external signing', true);
        await waitForSwitchValue('XbtExternalSignerSwitch', true);
        await device.launchApp({ newInstance: true });
        await device.disableSynchronization();
        await waitForWalletsList();
        await element(by.id('Imported Watch-only')).tap();
        await openSettings();
        await waitForSwitchValue('XbtStandardHardwareSwitch', true);
        await waitForSwitchValue('XbtUnifiedHardwareSwitch', false);
        await element(by.id('WalletDetailsScroll')).scrollTo('top');
        await visible('XbtExternalSignerSwitch', 'WalletDetailsScroll');
        await waitForSwitchValue('XbtExternalSignerSwitch', true);
        observed.standardOptInPersistedAfterRelaunch = true;
        await goBack();

        step('blocking PSBT without conflicting spend proof');
        await startFixtureSend();
        await prepare();
        await waitForText(invalidProofMessage, 60000);
        assert.equal(await dismissAlertByText('OK', 15000, false), true);
        await nativeExpect(element(by.id('PSBTHex'))).not.toExist();
        assert.deepEqual(fixture.transport.broadcasts, []);
        observed.missingProofBlocked = true;

        step('exporting this send only after explicit replay opt-out');
        await tapAfterTransition(() => element(by.id('SkipReplayCheckOnce')).tap());
        await nativeExpect(element(by.id('PSBTHex'))).not.toExist();
        await tapAfterTransition(() => element(by.id('CreateTransactionButton')).tap());
        await confirmDialog('Disable XBT-only protection for this send?', false);
        // The next tap must reach Send and open the protected confirmation.
        // Cancel that prompt too, before explicitly opting in again below.
        await waitForId('CreateTransactionButton');
        await tapAfterTransition(() => element(by.id('CreateTransactionButton')).tap());
        await confirmDialog('Confirm XBT payment', false);
        await waitForId('SkipReplayCheckOnce');
        await nativeExpect(element(by.id('StandardHardwareSigningNotice'))).not.toExist();
        await nativeExpect(element(by.id('PSBTHex'))).not.toExist();
        assert.deepEqual(fixture.transport.broadcasts, []);
        observed.oneSendOverrideCancelledBeforeExport = true;
        const proofReads = fixture.explorerRequests.length;
        await tapAfterTransition(() => element(by.id('SkipReplayCheckOnce')).tap());
        await nativeExpect(element(by.id('PSBTHex'))).not.toExist();
        await tapAfterTransition(() => element(by.id('CreateTransactionButton')).tap());
        await confirmDialog('Disable XBT-only protection for this send?', true);
        await waitForId('StandardHardwareSigningNotice', 60000);
        await waitForText('XBT-only protection is off for this send. This payment could also be replayed on the SHA-256 chain.');
        const unprotected = await copyUnsignedRequest();
        assert.equal(unprotected.inputCount, 1);
        assert.equal(Buffer.from(unprotected.txInputs[0].hash).reverse().toString('hex'), fixture.largerOutpoint.txid);
        assert.equal(unprotected.txInputs[0].index, fixture.largerOutpoint.vout);
        assert(unprotected.txOutputs.some(output => output.address === PUBLIC_RECIPIENT && output.value === 100000n));
        assert(unprotected.data.inputs.every(input => input.sighashType === bitcoin.Transaction.SIGHASH_ALL && !input.partialSig && !input.finalScriptWitness));
        assert.equal(fixture.explorerRequests.length, proofReads);
        assert.deepEqual(fixture.transport.broadcasts, []);
        observed.oneSendOverrideExportVerified = true;
        await goBack();
        await waitForId('CreateTransactionButton');

        step('blocking redirects and bounded-response failures over real native HTTPS');
        for (const mode of ['redirect', 'oversized', 'slow'] as const) {
          fixture.proof = mode;
          const before = fixture.explorerRequests.length;
          const beforeFault = fixture.faultResponses[mode];
          const started = Date.now();
          await prepare();
          // The native 8s deadline and the JS abort both map to DEADLINE.
          // Redirect and size violations map to INVALID_PROOF. Assert the
          // exact new reason-specific fail-closed message, not any alert.
          await waitForText(mode === 'slow' ? deadlineMessage : invalidResponseMessage, 60000);
          assert.equal(await dismissAlertByText('OK', 15000, false), true);
          assert(fixture.explorerRequests.length > before, mode + ' reached the TLS fixture');
          assert(fixture.faultResponses[mode] > beforeFault, mode + ' emitted its own TLS fault response');
          assert.deepEqual(fixture.transport.broadcasts, []);
          await nativeExpect(element(by.id('PSBTHex'))).not.toExist();
          if (mode === 'redirect') observed.nextSendProtectionRestored = true;
          if (mode === 'slow') observed.nativeHTTPTimeoutElapsedMs = Date.now() - started;
        }
        assert(fixture.redirectResponses > 0);
        assert.equal(fixture.redirectProbeRequests, 0);
        assert(fixture.malformedResponses >= 2);
        observed.nativeHTTPSFaultResponses = { ...fixture.faultResponses };
        observed.nativeHTTPSRedirectBlocked = true;
        observed.nativeHTTPSRedirectProbeRequests = fixture.redirectProbeRequests;
        observed.nativeHTTPSChunkLimitBlocked = true;
        observed.nativeHTTPSDeadlineBlocked = true;

        step('reviewing a replacement coin before Keystone export');
        fixture.proof = 'valid';
        await prepare();
        await waitForText('Review network fee', 60000);
        await nativeExpect(element(by.id('StandardHardwareSigningNotice'))).not.toExist();
        await confirmDialog('Review network fee', false);
        await waitForText('Updated payment cancelled');
        assert.equal(await dismissAlertByText('OK', 15000, false), true);
        await nativeExpect(element(by.id('StandardHardwareSigningNotice'))).not.toExist();
        assert.deepEqual(fixture.transport.broadcasts, []);
        observed.reselectionCancelledBeforeExport = true;

        await prepare();
        await waitForText('Review network fee', 60000);
        await confirmDialog('Review network fee', true);
        await waitForId('StandardHardwareSigningNotice', 60000);
        await visible('TextHelperForPSBT', 'PsbtWithHardwareScrollView');
        const request = await copyUnsignedRequest();
        // The fixture signer asserts the exact replacement outpoint and recipient amount.
        const signed = fixture.sign(request);
        observed.automaticReselectionVerified = true;
        observed.masterFingerprint = Buffer.from(request.data.inputs[0].bip32Derivation![0].masterFingerprint).toString('hex');
        observed.sighashType = request.data.inputs[0].sighashType;
        observed.clipboardRoundTrip = true;
        // Inject real animated QR fragments through the existing scanner input.
        // This exercises assembly/navigation, not camera optics or device signing.
        const parts = qrParts(signed);
        const abandonedParts = qrParts(request);
        assert(parts.length > 1 && abandonedParts.length > 1);
        assert.notEqual(parts.join(), abandonedParts.join());
        await element(by.id('PsbtWithHardwareScrollView')).scrollTo('top');
        await visible('PsbtTxScanButton', 'PsbtWithHardwareScrollView');
        await element(by.id('PsbtTxScanButton')).tap();
        await injectFragment(abandonedParts[0]);
        await waitForId('UrProgressBar');
        await nativeExpect(element(by.id('SignedTransactionHex'))).not.toExist();
        await waitForId('ScanQrCancelButton');
        await element(by.id('ScanQrCancelButton')).tap();
        await waitForId('PsbtTxScanButton');
        await tapAfterTransition(() => element(by.id('PsbtTxScanButton')).tap());
        for (const part of [...parts].reverse()) await injectFragment(part);
        observed.animatedQrFragmentCount = parts.length;
        observed.canceledQrSessionDiscarded = true;
        await waitForId('SignedTransactionHex');
        const hex = await text('SignedTransactionHex');
        assert.equal(hex, signed.clone().finalizeAllInputs().extractTransaction().toHex());
        observed.protectedReturnedBytesMatched = true;
        assert.equal(bitcoin.Transaction.fromHex(hex).ins[0].witness[0].at(-1), 1);
        assert.deepEqual(fixture.transport.broadcasts, []);

        step('blocking stale separation after a real Core reorg');
        const priorTip = await fixture.core.rpc('getbestblockhash');
        const priorInactiveReads = fixture.inactiveConflictReads;
        await fixture.reorg(true);
        assert.notEqual(await fixture.core.rpc('getbestblockhash'), priorTip);
        await visible('PsbtWithHardwareWalletBroadcastTransactionButton', 'SignedTransactionScroll');
        await element(by.id('PsbtWithHardwareWalletBroadcastTransactionButton')).tap();
        await waitForText(invalidProofMessage, 60000);
        assert.equal(await dismissAlertByText('OK', 15000, false), true);
        assert.deepEqual(fixture.transport.broadcasts, []);
        assert.equal(await text('SignedTransactionHex'), hex);
        assert(fixture.inactiveConflictReads > priorInactiveReads, 'Expected a fresh lookup of the invalidated conflict');
        observed.reorgBeforeBroadcastBlocked = true;

        step('retrying the unchanged reviewed transaction with restored proof');
        await fixture.reorg(false);
        assert.equal(await fixture.core.rpc('getbestblockhash'), priorTip);
        // Alert dismissal is asynchronous on iOS. This same reviewed screen already
        // showed the Send button before the failure; its short content need not scroll.
        // Wait for the actual control rather than forcing an invalid scroll gesture.
        await waitFor(element(by.text(invalidProofMessage))).not.toBeVisible().withTimeout(15000);
        await waitForId('PsbtWithHardwareWalletBroadcastTransactionButton', 30000);
        assert.equal(await text('SignedTransactionHex'), hex);
        assert.deepEqual(fixture.transport.broadcasts, []);
        await element(by.id('PsbtWithHardwareWalletBroadcastTransactionButton')).tap();
        await waitForId('SendSuccessDone', 60000);
        assert.deepEqual(fixture.transport.broadcasts, [hex]);
        Object.assign(observed, await fixture.settle(hex));
        observed.broadcastCount = 1;
        observed.nativeElectrumMethods = fixture.transport.counts;
        observed.nativeTlsConnections = fixture.transport.tlsConnections;
        observed.explorerCalls = fixture.explorerRequests.length;
        assert(fixture.explorerRequests.some(call => call.provider === 'evidence'));
        assert(fixture.explorerRequests.some(call => call.provider === 'anchor'));
        observed.bothExplorerRoutesVerified = true;
      },
      cleanup: () => fixture.stop(),
      writeReceipt: outcome => {
        writeFileSync(
          path.join(artifacts, publicProtected && oneSendOnly ? 'one-send-receipt.json' : 'receipt.json'),
          JSON.stringify(
            {
              sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
                encoding: 'utf8',
              }).trim(),
              observedAt: new Date().toISOString(),
              workflowRunId: process.env.GITHUB_RUN_ID,
              workflowRunAttempt: process.env.GITHUB_RUN_ATTEMPT,
              testSha256: createHash('sha256').update(readFileSync(__filename)).digest('hex'),
              cleanupComplete: fixture.cleanupComplete,
              ...observed,
              nativeTlsConnections: fixture.transport.tlsConnections,
              nativeCheckpointRequests: fixture.transport.checkpointRequests,
              nativeElectrumMethods: fixture.transport.counts,
              ...outcome,
              limitations:
                'Simulator-only build overlay. Public test seed held by host signer, not app. Explorer HTTPS routes share one Core node. Scanner text injection, not camera. No physical Keystone or real funds.',
            },
            null,
            2,
          ) + '\n',
        );
      },
    });
  };
  if (standardScope) {
    it('returns one ordinary Keystone signature and restores Unified protection on the next send', () => qualify(true), 22 * 60 * 1000);
  }
  if (!standardScope || publicProtected) {
    it('preserves watch-only origin, requires separation, and rechecks before one native TLS broadcast', () => qualify(false), 22 * 60 * 1000);
  }
});
