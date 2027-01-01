import 'react-native-get-random-values';
import '../../../shim';
import { AppRegistry, NativeModules, Platform } from 'react-native';
import FS from 'react-native-fs';
import { Transaction, address } from 'bitcoinjs-lib';
import { ECPairFactory } from 'ecpair';
import ecc from '../../../blue_modules/noble_ecc';
import * as BlueElectrum from '../../../blue_modules/BlueElectrum';
import { WatchOnlyWallet } from '../../../class/wallets/watch-only-wallet';
import { XbtSegwitBech32Wallet } from '../../../class/wallets/xbt-segwit-bech32-wallet';
import { chain, state } from './network';
import { STANDARD_HARDWARE_ONE_SEND_ENABLED, STANDARD_HARDWARE_RELEASE_ENABLED } from '../../../class/xbt/standard-hardware-platform';

// Only static stage labels may leave this fixture. Never serialize exceptions or transaction data.
let stage = 'capability';
async function checkSend() {
  if (NativeModules.XBTLightningBridge?.xbtNetwork !== 'regtest') throw new Error('Regtest bridge required');
  const capabilities = NativeModules.RedWalletSeparationHTTP;
  if (Platform.OS !== 'android' || !global.HermesInternal || typeof capabilities?.androidQualification !== 'boolean')
    throw new Error('Android Hermes and native qualification module required');
  if (typeof capabilities.get !== 'function' || typeof capabilities.cancel !== 'function') throw new Error('Missing native proof methods');
  const capabilityReceipt = {
    platform: Platform.OS,
    nativeQualification: capabilities.androidQualification,
    protectedModeEnabled: STANDARD_HARDWARE_RELEASE_ENABLED,
    oneSendEnabled: STANDARD_HARDWARE_ONE_SEND_ENABLED,
  };
  if (!capabilities.androidQualification) {
    if (STANDARD_HARDWARE_RELEASE_ENABLED || STANDARD_HARDWARE_ONE_SEND_ENABLED) throw new Error('Default build unexpectedly enabled');
    return { ...capabilityReceipt, submitted: state.submitted.length };
  }
  if (!STANDARD_HARDWARE_RELEASE_ENABLED || !STANDARD_HARDWARE_ONE_SEND_ENABLED) throw new Error('Native qualification was not recognized');
  // Use the same synthetic two-input scenario as the offline iPhone test.
  stage = 'fixture';
  const signer = new XbtSegwitBech32Wallet();
  signer.setSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  const wallet = new WatchOnlyWallet();
  wallet.xbt_network = true;
  wallet.setSecret('[73c5da0a/84h/0h/0h]' + signer.getXpub()).init();
  wallet.setUseWithHardwareWalletEnabled(true);
  wallet.setHardwareSigningMode('standard');
  const receive = wallet._getExternalAddressByIndex(0);
  state.parents = [chain.sharedReward, chain.mined].map(reward => {
    const tx = new Transaction();
    tx.addInput(reward.getHash(), 0);
    tx.addOutput(address.toOutputScript(receive), 70_000n);
    return tx;
  });
  const coins = state.parents.map(tx => ({
    txid: tx.getId(),
    vout: 0,
    address: receive,
    value: 70_000,
    confirmations: 10,
  }));
  wallet._hdWalletInstance.getTransactions = () =>
    state.parents.map(tx => ({
      txid: tx.getId(),
      rawHex: tx.toHex(),
      confirmations: 10,
    }));
  if (!(await BlueElectrum.ensureConnected())) throw new Error('Fixture connection failed');
  stage = 'preparation';
  const { psbt } = await wallet.createStandardHardwareSend(
    coins,
    [{ address: signer._getExternalAddressByIndex(1), value: 100_000 }],
    1,
    wallet._getInternalAddressByIndex(0),
  );
  const replayCheckSkipped = wallet.replayCheckSkippedFor(psbt);
  if (psbt.inputCount !== 2 || replayCheckSkipped || !state.rewardReads) throw new Error('Protected mixed-input preparation failed');
  stage = 'return';
  const signed = psbt.clone();
  signed.signAllInputs(ECPairFactory(ecc).fromWIF(signer._getWifForAddress(receive)));
  const hex = wallet.combinePsbt(psbt, signed).toHex();
  stage = 'burial';
  state.depth = 99;
  let blocked = false;
  try {
    await wallet.broadcastTx(hex);
  } catch (error) {
    blocked = error.reason === 'NEGATIVE_PROOF';
  }
  if (!blocked || state.submitted.length) throw new Error('Reduced burial did not block submission');
  stage = 'recheck';
  const before = state.rewardReads;
  state.depth = 100;
  state.failNext = true;
  if (!(await wallet.broadcastTx(hex)) || state.rewardReads <= before) throw new Error('Broadcast did not recheck the reward');
  if (state.submitted.length !== 1 || state.submitted[0] !== hex) throw new Error('Submitted bytes differ from reviewed return');
  return {
    ...capabilityReceipt,
    inputCount: psbt.inputCount,
    replayCheckSkipped,
    reducedBurialBlocked: blocked,
    submitted: state.submitted.length,
    exactBytes: state.submitted[0] === hex,
    rewardRechecked: state.rewardReads > before,
    transientFailureRecovered: state.injectedFailures === 1,
    txid: Transaction.fromHex(hex).getId(),
  };
}
AppRegistry.registerComponent('BlueWallet', () => () => null);
const receipt = FS.DocumentDirectoryPath + '/exclusive-send.json';
checkSend()
  .catch(() => ({ failedStage: stage }))
  .then(result => FS.writeFile(receipt, JSON.stringify(result)))
  .catch(() => FS.writeFile(receipt, JSON.stringify({ failedStage: 'storage' })))
  // A separate failure marker lets the emulator stop polling if both document
  // writes fail. It never contains a receipt and cannot qualify a build.
  .catch(() => FS.writeFile(FS.CachesDirectoryPath + '/exclusive-send-storage-failed', 'failed'))
  .catch(() => console.error('Android offline fixture could not store its receipt'));
