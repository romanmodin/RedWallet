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
  const read = () => NativeModules.RedWalletSeparationHTTP.readXbtTip('personal-lab-' + (++calls));
  const check = () => verifyMinedRequestFunding(fixture.request, fixture.collect, read, () => {});
  await check();
  await FS.writeFile(dir + '/disconnect-reference', '1');
  try { await check(); } catch (error) {
    if (error.code !== 'proof_tip_failed') throw error;
    return {protectedRequestPassed:true, disconnectedRequestBlocked:true, calls};
  }
  throw new Error('Disconnected request passed');
}
AppRegistry.registerComponent('BlueWallet', () => () => null);
Promise.resolve().then(probe).catch(e => ({error:String(e)})).then(r => FS.writeFile(dir + '/personal-result.json', JSON.stringify(r)));
