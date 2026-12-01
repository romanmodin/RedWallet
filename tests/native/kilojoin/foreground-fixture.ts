// Disposable identities shared by the simulator participant and its loopback relay.
import ecc from '../../../blue_modules/noble_ecc';
export const testKey = (n: number) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
export const testPub = (n: number) => Buffer.from(ecc.pointFromScalar(testKey(n), true)!.slice(1)).toString('hex');
export const voteId = 'ab'.repeat(16);
export const coinId = '42'.repeat(32);
