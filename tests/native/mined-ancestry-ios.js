import '../../shim';
import { AppRegistry, NativeModules } from 'react-native';
import FS from 'react-native-fs';
import { discoverMinedAncestry } from '../../class/xbt/mined-ancestry-discovery';
import { verifyMinedRequestFunding } from '../../class/xbt/mined-request-funding';
import { verifyPhysicalKeystoneReturn, syntheticMinedRequest, verifySignedControlRejected, verifySyntheticOneXbtRequest } from './mined-ancestry-protected-case';
import { fixture, reward } from '../helpers/mined-ancestry-fixture';
import { verifyMinedAncestry } from '../../class/xbt/separation-proof';

import { checkCheckpointWork } from '../helpers/checkpoint-work';

let stage = 'linked ancestry';

async function checkAncestry() {
  stage = 'checkpoint header work';
  const checkpointWorkVerified = checkCheckpointWork();
  stage = 'linked ancestry';
  const f = fixture(975000, true);
  const verify = path => verifyMinedAncestry(f.selected, path, f.proof, f.anchor);
  const linked = verify(f.path).getId() === f.mined.getId();
  let unrelatedRejected = false;
  try {
    verify([f.path[0], reward(3).toHex()]);
  } catch (error) {
    unrelatedRejected = error.message.includes('separation');
  }
  const raws = Object.fromEntries([f.spend, f.mined, f.sharedReward].map(tx => [tx.getId(), tx.toHex()]));
  const readRaw = async ids => Object.fromEntries(ids.map(id => [id, raws[id]]));
  const found = [];
  for await (const candidate of discoverMinedAncestry(f.selected, readRaw, () => {})) {
    found.push(verify(candidate.path).getId());
  }
  const secondParentDiscovered = found.length === 1 && found[0] === f.mined.getId();
  stage = 'one-input send and replaced tip';
  const protectedCase = await verifySyntheticOneXbtRequest({ omitSharedParent: true });
  stage = 'two-input fixture';
  const pair = syntheticMinedRequest({ twoInputs: true, omitSharedParent: true });
  stage = 'two-input verification';
  await verifyMinedRequestFunding(pair.request, pair.collect, pair.readTip, () => {});
  stage = '6480-block fixture';
  const mature = syntheticMinedRequest({ rewardEra: 'pre-expiry', omitSharedParent: true });
  stage = '6480-block verification';
  await verifyMinedRequestFunding(mature.request, mature.collect, mature.readTip, () => {});
  stage = 'unsigned public hardware request';
  const prepared = syntheticMinedRequest({ preparedHardwareRequest: true });
  await verifyMinedRequestFunding(prepared.request, prepared.collect, prepared.readTip, () => {});
  stage = 'physical Keystone signed return';
  const physicalKeystoneReturnVerified = await verifyPhysicalKeystoneReturn();
  stage = 'signed control at submission';
  const unrelatedSignedSubmissionBlocked = await verifySignedControlRejected();
  stage = 'unconfigured compiled reference bridge';
  if (typeof NativeModules.RedWalletSeparationHTTP.editXbtReference !== 'function') throw new Error('Native XBT reference editor missing');
  let unconfiguredNativeTipRejected = false;
  try {
    await NativeModules.RedWalletSeparationHTTP.readXbtTip('synthetic-ancestry-no-endpoint');
  } catch (error) {
    if (error.code !== 'proof_tip_failed') throw error;
    unconfiguredNativeTipRejected = true;
  }
  return { ...protectedCase, checkpointWorkVerified, physicalKeystoneReturnVerified, preparedUnsignedHardwareRequestVerified: true, unconfiguredNativeTipRejected, unrelatedSignedSubmissionBlocked, preExpiryMatureSendVerified: true, twoInputsVerified: pair.request.inputCount === 2, partialHistoryVerified: protectedCase.unsignedOneXbtVerified, secondParentDiscovered, hermes: !!global.HermesInternal, linked, unrelatedRejected };
}

AppRegistry.registerComponent('BlueWallet', () => () => null);
Promise.resolve().then(checkAncestry).catch(error => ({ stage, error: String(error).slice(0, 400) })).then(result =>
  FS.writeFile(FS.DocumentDirectoryPath + '/ancestry-result.json', JSON.stringify(result)),
);
