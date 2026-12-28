// Offline transports for the dedicated simulator bundle only.
import { Transaction, crypto } from 'bitcoinjs-lib';
import { fixture } from '../../helpers/mined-ancestry-fixture';
import { SeparationEvidenceError } from '../../../class/xbt/separation-error';
import { XBT_MAINNET_CHECKPOINT_HEADER } from '../../../class/xbt/electrum-checkpoint';
import { SEPARATION_EVIDENCE, SEPARATION_ANCHOR, validateSeparationRequest } from '../../../class/xbt/separation-http-policy';

export const chain = fixture();
export const state = { parents: [], submitted: [], rewardReads: 0, depth: 100, failNext: false, injectedFailures: 0 };
const { anchor, canonical, proof } = chain;
const tip = Buffer.alloc(80);
tip.writeUInt32LE(2_000_000_000, 68);
const tipHash = Buffer.from(crypto.hash256(tip)).reverse().toString('hex');

export async function getSeparationHTTPResponse(url, limit, signal) {
  validateSeparationRequest(url, limit);
  if (state.failNext) {
    state.failNext = false;
    state.injectedFailures++;
    throw new SeparationEvidenceError('TRANSPORT');
  }
  if (signal.aborted) throw new Error('Proof read canceled');
  const base = url.startsWith(SEPARATION_EVIDENCE + '/') ? SEPARATION_EVIDENCE : SEPARATION_ANCHOR;
  const path = url.slice(base.length);
  const height = anchor.height + state.depth - 1;
  const block = '/block/' + anchor.blockHash;
  const replies = {
    '/block-height/961640': '00000000000000000001d82da6ecccf08e07afa383f9212b0e1b95cc72430c00',
    '/blocks/tip/height': String(height),
    ['/block-height/' + height]: tipHash,
    ['/block/' + tipHash + '/header']: tip.toString('hex'),
    ['/block-height/' + anchor.height]: anchor.blockHash,
    [block]: JSON.stringify({
      id: anchor.blockHash,
      height: anchor.height,
      tx_count: anchor.txCount,
    }),
    [block + '/txid/0']: canonical.getId(),
    [block + '/header']: proof.header,
    ['/tx/' + canonical.getId() + '/hex']: canonical.toHex(),
    ['/tx/' + canonical.getId() + '/merkle-proof']: JSON.stringify({
      block_height: anchor.height,
      pos: 0,
      merkle: proof.merkle,
    }),
  };
  if (!(path in replies)) throw new Error('Unexpected synthetic explorer request');
  if (path === block + '/txid/0') state.rewardReads++;
  return { body: replies[path], serverTime: 2_000_000_000 };
}

export class FixtureClient {
  async initElectrum() {
    return ['ElectrumPersonalServer', '1.4'];
  }

  async blockchainBlock_header() {
    return XBT_MAINNET_CHECKPOINT_HEADER;
  }

  async blockchainHeaders_subscribe() {
    return { height: 1_000_009 };
  }

  async blockchainScripthash_getHistory() {
    return state.parents.map(tx => ({
      tx_hash: tx.getId(),
      height: 1_000_000,
    }));
  }

  async blockchainTransaction_get(id) {
    return [...state.parents, chain.mined, chain.sharedReward].find(tx => tx.getId() === id)?.toHex();
  }

  async blockchainTransaction_broadcast(hex) {
    state.submitted.push(hex);
    return Transaction.fromHex(hex).getId();
  }

  async server_ping() {
    return null;
  }

  close() {}
}
