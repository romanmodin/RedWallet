import '../../shim';
import {AppRegistry, NativeModules} from 'react-native';
import FS from 'react-native-fs';
import {syntheticMinedRequest} from './mined-ancestry-protected-case';
import {verifyMinedRequestFunding} from '../../class/xbt/mined-request-funding';

const dir = FS.DocumentDirectoryPath;
async function probe() {
  const fixture = syntheticMinedRequest({preparedHardwareRequest:true});
  await FS.writeFile(dir + '/reference-fixture.json', JSON.stringify(await fixture.readTip()));
  let calls = 0;
  let successfulReads = 0;
  let nativeErrorCode;
  const read = async () => {
    try {
      const tip = await NativeModules.RedWalletSeparationHTTP.readXbtTip('personal-lab-' + (++calls));
      successfulReads++;
      return tip;
    } catch (error) {
      nativeErrorCode = error.code;
      throw error;
    }
  };
  const check = () => verifyMinedRequestFunding(fixture.request, fixture.collect, read, () => {});
  await check();
  if (successfulReads !== 2 || calls !== 2) throw new Error('Expected two successful reference reads before disconnect');
  await FS.writeFile(dir + '/disconnect-reference', '1');
  try {
    await check();
  } catch (error) {
    if (
      error.message !== 'Coin separation could not be verified. Standard signing is blocked.' ||
      nativeErrorCode !== 'proof_tip_failed' || calls !== 3 || successfulReads !== 2
    ) throw error;
    return {protectedRequestPassed: true, disconnectedRequestBlocked: true, calls, successfulReads, nativeErrorCode, signingError: error.message};
  }
  throw new Error('Disconnected request passed');
}
AppRegistry.registerComponent('BlueWallet', () => () => null);
Promise.resolve().then(probe).catch(e => ({error:String(e)})).then(r => FS.writeFile(dir + '/personal-result.json', JSON.stringify(r)));
