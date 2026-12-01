import 'react-native-get-random-values';
import '../../../../shim';
import React, { useEffect, useState } from 'react';
import { AppRegistry, AppState, NativeModules, StyleSheet, Text, View } from 'react-native';
import { conversationKey, decrypt, encrypt, NostrEvent, signEvent, verifyEvent } from '../../../../class/xbt/kilojoin/crypto';
import { memberMac, tokenHash } from '../../../../class/xbt/kilojoin/protocol';
import { nativeEntropy } from '../../../../class/xbt/kilojoin/wallet-adapter';
import { testKey, testPub, voteId } from '../foreground-fixture';
import { runForegroundRound, installLoopbackRelay } from '../foreground-round';

// Fixed disposable identity bounds Keychain usage across launches. Each launch overwrites
// this fixture's saved vote and creates a fresh relay, acknowledgement and process marker.
const pool = 'da'.repeat(16);
const relay = NativeModules.KiloJoinFixtureRelay;
const delay = () => new Promise(resolve => setTimeout(resolve, 350));

function observed(events: NostrEvent[], type: 'vote' | 'sync') {
  return events.some(event => {
    if (!verifyEvent(event) || event.pubkey !== testPub(9)) throw new Error('Unexpected participant signature');
    const body = JSON.parse(decrypt(event.content, conversationKey(testKey(9), testPub(9))));
    if (body.token_hash !== tokenHash(pool)) throw new Error('Unexpected participant token');
    if (body.type !== type) return false;
    if (type === 'sync') return body.mac === memberMac(pool, 'sync', body.at);
    return body.vote_id === voteId && body.accept === false && body.mac === memberMac(pool, 'vote', voteId, false);
  });
}

async function exercise(show: (message: string) => void) {
  if (!relay) throw new Error('Missing device fixture relay');
  const ack = {
    type: 'vote_ack',
    n: 1,
    vote_id: voteId,
    token_hash: tokenHash(pool),
    status: 'recorded',
    accept: false,
  };
  const event = signEvent(
    {
      kind: 2023,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', testPub(9)]],
      content: encrypt(JSON.stringify(ack), conversationKey(testKey(2), testPub(9)), nativeEntropy(32)),
    },
    testKey(2),
    nativeEntropy(32),
  );
  let status = '';
  let instance = '';
  let ready = false;
  let leftAfterVote = false;
  const lifecycle = AppState.addEventListener('change', state => {
    if (ready && state === 'background') leftAfterVote = true;
  });
  try {
    const port = await relay.start(JSON.stringify(event));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback port');
    installLoopbackRelay(port);
    // Propagate setup errors even if the relay never receives the first vote.
    const round = runForegroundRound(pool, message => {
      status = message;
      if (/^ready [a-f0-9]{32}$/.test(message)) instance = message.slice(6);
    }).catch(error => {
      status = 'Startup failed. ' + error.message;
    });
    const deadline = Date.now() + 180000;

    while (Date.now() < deadline) {
      if (status && !status.startsWith('ready ') && !status.startsWith('recovered ')) throw new Error(status);
      const wire = await relay.observations();
      if (!ready && instance && observed(wire.initial, 'vote')) {
        ready = true;
        show('Ready. Go to the Home Screen, then reopen this app within two minutes. Leave it in the app switcher.');
      }
      if (leftAfterVote && AppState.currentState === 'active' && status === 'recovered ' + instance && observed(wire.resumed, 'sync')) {
        await round;
        show('Passed. The same app process reconnected, saved the creator acknowledgement, and kept the original input reserved.');
        return;
      }
      await delay();
    }
    throw new Error('Timed out waiting for the vote, foreground reconnect, or saved acknowledgement.');
  } finally {
    lifecycle.remove();
    relay.stop();
  }
}

function DeviceFixture() {
  const [message, show] = useState('Starting a synthetic voting round…');
  useEffect(() => {
    exercise(show).catch(error => show('Failed. ' + error.message));
  }, []);
  return (
    <View style={styles.page}>
      <Text style={styles.title}>KiloJoin foreground check</Text>
      <Text style={styles.message} testID="KilojoinDeviceResult">
        {message}
      </Text>
    </View>
  );
}
const styles = StyleSheet.create({
  page: {
    flex: 1,
    justifyContent: 'center',
    padding: 28,
    backgroundColor: 'white',
  },
  title: { fontSize: 24, color: 'black', fontWeight: '600', marginBottom: 16 },
  message: { fontSize: 18, color: 'black' },
});
AppRegistry.registerComponent('BlueWallet', () => DeviceFixture);
