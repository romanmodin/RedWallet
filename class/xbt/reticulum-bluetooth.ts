import { gcm } from '@noble/ciphers/aes';
import { sha256 } from '@noble/hashes/sha256';
import { NativeModules } from 'react-native';
import { randomBytes } from '../rng';

export async function bluetoothReceipt(invite: string, raw: Uint8Array, network: string) {
  if (!/^rwble1:[0-9a-f]{64}$/i.test(invite)) throw new Error('Enter the Bluetooth invitation shown on the gateway.');
  const key = Buffer.from(invite.slice(7), 'hex');
  const id = Buffer.from(sha256(key)).toString('hex').slice(0, 32);
  const service = [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-');
  const nonce = await randomBytes(12);
  const context = Buffer.from('RedWallet BLE v1/' + network);
  const sealed = gcm(key, nonce, context).encrypt(raw);
  const request = Buffer.concat([nonce, sealed]);
  const encoded = await NativeModules.ReticulumBluetooth.exchange(service, request.toString('base64'));
  const response = Buffer.from(encoded, 'base64');
  if (response.length < 29 || response.length > 512) throw new Error('Incomplete Bluetooth receipt.');
  const aad = Buffer.concat([context, Buffer.from('/receipt/'), nonce]);
  const decoded = gcm(key, response.subarray(0, 12), aad).decrypt(response.subarray(12));
  return JSON.parse(Buffer.from(decoded).toString('utf8'));
}
