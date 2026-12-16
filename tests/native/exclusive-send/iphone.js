import 'react-native-get-random-values';
import '../../../shim';
import { AppRegistry, NativeModules } from 'react-native';
import FS from 'react-native-fs';
import { Transaction, address } from 'bitcoinjs-lib';
import { ECPairFactory } from 'ecpair';
import ecc from '../../../blue_modules/noble_ecc';
import * as BlueElectrum from '../../../blue_modules/BlueElectrum';
import { WatchOnlyWallet } from '../../../class/wallets/watch-only-wallet';
import { XbtSegwitBech32Wallet } from '../../../class/wallets/xbt-segwit-bech32-wallet';
import { chain, state } from './network';

async function checkSend() {
  if (!global.HermesInternal || NativeModules.RedWalletSeparationHTTP?.internalKeystone !== true)
    throw new Error('Internal iPhone build required');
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
  const { psbt } = await wallet.createStandardHardwareSend(
    coins,
    [{ address: signer._getExternalAddressByIndex(1), value: 100_000 }],
    1,
    wallet._getInternalAddressByIndex(0),
  );
  if (psbt.inputCount !== 2 || wallet.replayCheckSkippedFor(psbt) || !state.rewardReads)
    throw new Error('Protected mixed-input preparation failed');
  const before = state.rewardReads;
  const signed = psbt.clone();
  signed.signAllInputs(ECPairFactory(ecc).fromWIF(signer._getWifForAddress(receive)));
  const hex = wallet.combinePsbt(psbt, signed).toHex();
  state.depth = 99;
  let blocked = false;
  try {
    await wallet.broadcastTx(hex);
  } catch (error) {
    blocked = error.reason === 'NEGATIVE_PROOF';
  }
  if (!blocked || state.submitted.length) throw new Error('Reduced burial did not block submission');
  state.depth = 100;
  state.failNext = true;
  if (!(await wallet.broadcastTx(hex)) || state.rewardReads <= before) throw new Error('Broadcast did not recheck the reward');
  if (state.submitted.length !== 1 || state.submitted[0] !== hex) throw new Error('Submitted bytes differ from reviewed return');
  return {
    inputCount: psbt.inputCount,
    replayCheckSkipped: false,
    reducedBurialBlocked: blocked,
    submitted: 1,
    exactBytes: true,
    rewardRechecked: true,
    transientFailureRecovered: state.injectedFailures === 1,
    txid: Transaction.fromHex(hex).getId(),
  };
}
AppRegistry.registerComponent('BlueWallet', () => () => null);
checkSend()
  .catch(error => ({ error: String(error).slice(0, 450) }))
  .then(result => FS.writeFile(FS.DocumentDirectoryPath + '/exclusive-send.json', JSON.stringify(result)));
