import { Transaction, crypto } from 'bitcoinjs-lib';
import { NativeModules } from 'react-native';
import { assertXbtUnifiedTransaction } from './broadcast-validation';

export const reticulumNetwork = __DEV__ ? 'regtest' : 'main';

export async function sendViaReticulum(address: string, code: string, hex: string): Promise<string> {
  if (!hex || hex.length > 200_000 || hex.length % 2 || /[^0-9a-f]/i.test(hex)) {
    throw new Error('Enter a complete signed XBT transaction (up to 100,000 bytes).');
  }
  assertXbtUnifiedTransaction(hex);
  const raw = Buffer.from(hex, 'hex');
  const txid = Transaction.fromBuffer(raw).getId();
  const sha256 = Buffer.from(crypto.sha256(raw)).toString('hex');
  const receipt = await NativeModules.ReticulumGateway.submit(address.trim(), code.trim(), hex, reticulumNetwork);
  if (receipt?.status === 'rejected') throw new Error('The XBT node rejected this transaction.');
  if (receipt?.status !== 'accepted' || receipt.network !== reticulumNetwork || receipt.txid !== txid || receipt.sha256 !== sha256) {
    throw new Error('Gateway acceptance could not be verified. Check transaction status before sending again.');
  }
  return txid;
}
