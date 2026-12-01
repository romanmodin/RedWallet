// Standalone simulator bundle. The distribution entry point never imports this module.
import 'react-native-get-random-values';
import '../../../shim';
import React, { useEffect, useState } from 'react';
import { AppRegistry, Settings, Text, View } from 'react-native';
import { address } from 'bitcoinjs-lib';
import ecc from '../../../blue_modules/noble_ecc';
import { BlueApp } from '../../../class/blue-app';
import { XbtSegwitBech32Wallet } from '../../../class/wallets/xbt-segwit-bech32-wallet';
import { activePool } from '../../../class/xbt/kilojoin/active-pool';
import { MixingClient, SavedMember } from '../../../class/xbt/kilojoin/client';
import { signEvent } from '../../../class/xbt/kilojoin/crypto';
import { RELAY, Terms, tokenHash } from '../../../class/xbt/kilojoin/protocol';
import { change, ownershipMessage, outpoint, Coin } from '../../../class/xbt/kilojoin/transaction';
import { SessionVault } from '../../../class/xbt/kilojoin/vault';
import { nativeEntropy } from '../../../class/xbt/kilojoin/wallet-adapter';
import vectors from '../../../class/xbt/kilojoin/startup-self-test-vectors.json';
import { coinId, testKey, testPub, voteId } from './foreground-fixture';

async function run(show: (value: string) => void) {
  const poolId = Settings.get('KilojoinTestPool');
  const port = Number(Settings.get('KilojoinTestPort'));
  if (typeof poolId !== 'string' || !/^[a-f0-9]{32}$/.test(poolId) || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Missing simulator relay');
  // Fail closed on every endpoint except the participant's relay. Use the native WebSocket on loopback.
  const NativeSocket = globalThis.WebSocket;
  globalThis.WebSocket = class extends NativeSocket {
    constructor(url: string) {
      if (url !== RELAY) throw new Error('Unexpected fixture socket');
      super('ws://127.0.0.1:' + port);
    }
  };
  const instance = Buffer.from(nativeEntropy(16)).toString('hex');
  const wallet = new XbtSegwitBech32Wallet();
  wallet.setSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  const mixAddress = wallet._getExternalAddressByIndex(1);
  const changeAddress = wallet._getInternalAddressByIndex(0);
  const app = BlueApp.getInstance();
  if (app.wallets.length) throw new Error('Expected an empty fixture process');
  app.wallets.push(wallet);
  const now = Math.floor(Date.now() / 1000);
  const terms: Terms = {
    ...vectors[0].terms,
    app: 'kilowallet',
    network: 'blake2b',
    script: 'p2wpkh',
    v: 6,
    id: poolId,
    public_key: testPub(9),
    creator: testPub(2),
    peers: 2,
    outputs: 1,
    payments: [],
    state: 'open',
    timeout: now + 600,
    async: { vote: 600, outputs: 300, sign: 1200, final: now + 3600 },
  };
  const coin: Coin = {
    txid: coinId,
    vout: 0,
    value: 35000000,
    type: 'p2wpkh',
    pubkey: Buffer.from(ecc.pointFromScalar(testKey(1), true)!).toString('hex'),
  };
  const joinPub = testPub(7);
  const seat = {
    join_pub: joinPub,
    token_hash: tokenHash(poolId),
    coins: [coin],
    proofs: [Buffer.from(ecc.signDER(ownershipMessage(poolId, joinPub, coin), testKey(1))).toString('hex')],
    change_script: Buffer.from(address.toOutputScript(changeAddress)).toString('hex'),
    change_value: change(coin.value, terms.denomination, terms.fee_rate, 1, terms.script, 1)!,
  };
  const peerCoin = { ...coin, txid: '24'.repeat(32), pubkey: Buffer.from(ecc.pointFromScalar(testKey(3), true)!).toString('hex') };
  const peerSeat = {
    ...seat,
    join_pub: terms.public_key,
    token_hash: tokenHash('22'.repeat(16)),
    coins: [peerCoin],
    proofs: [Buffer.from(ecc.signDER(ownershipMessage(poolId, terms.public_key, peerCoin), testKey(3))).toString('hex')],
    change_script: '0014' + '33'.repeat(20),
  };
  const saved: SavedMember = {
    format: 1,
    member: {
      poolEvent: signEvent(
        {
          kind: 32022,
          created_at: now,
          tags: [
            ['d', poolId],
            ['t', 'kilojoin'],
          ],
          content: JSON.stringify(terms),
        },
        testKey(9),
        nativeEntropy(32),
      ),
      startedAt: now,
      joinSecret: testKey(7).toString('hex'),
      seat,
      maxFee: 10000,
      mixAddresses: [mixAddress],
      changeAddress,
    },
    state: {
      phase: 'voting',
      phaseStartedAt: now,
      welcomedAt: now,
      sequence: 2,
      seats: [seat, peerSeat],
      signatures: {},
      deadline: now + 600,
      token: poolId,
      poolSecret: testKey(9).toString('hex'),
      voteId,
      voteSequence: 2,
      voteNumber: 1,
      closingResponse: { voteId, accept: false },
    },
  };
  wallet._kilojoinJournals = {
    [poolId]: {
      version: 1,
      protocol: 6,
      phase: 'joined',
      attemptId: joinPub,
      poolId,
      walletId: wallet.getID(),
      reserved: [outpoint(coin)],
      deadline: terms.async.final,
    },
  };
  const vault = new SessionVault(wallet.getID(), poolId, joinPub);
  await vault.save(saved);
  await activePool.start(wallet, update => MixingClient.resume(wallet, poolId, update));
  show('ready ' + instance);
  const unsubscribe = activePool.subscribe(active => {
    if (active?.view?.session.acknowledgedVote !== voteId || active.view.relayInterrupted) return;
    if (active.view.journal.phase !== 'joined' || active.view.journal.reserved.join() !== outpoint(coin) || active.automatic)
      return show('invalid recovered reservation');
    unsubscribe();
    vault
      .load()
      .then(value => {
        const state = (value as SavedMember)?.state;
        show(
          state?.acknowledgedVote === voteId && state.closingResponse?.accept === false ? 'recovered ' + instance : 'invalid saved vote',
        );
      })
      .catch(() => show('vault read failed'));
  });
}
function Fixture() {
  const [status, show] = useState('starting');
  useEffect(() => {
    run(show).catch(error => show('failed ' + error.message));
  }, []);
  return (
    <View>
      <Text testID="KilojoinForegroundResult">{status}</Text>
    </View>
  );
}
AppRegistry.registerComponent('BlueWallet', () => Fixture);
