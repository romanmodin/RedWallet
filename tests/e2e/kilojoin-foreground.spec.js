import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { conversationKey, decrypt, encrypt, signEvent, verifyEvent } from '../../class/xbt/kilojoin/crypto';
import { memberMac, tokenHash } from '../../class/xbt/kilojoin/protocol';
import { testKey, testPub, voteId } from '../native/kilojoin/foreground-fixture';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Run only against the standalone simulator fixture bundle.
(process.env.KILOJOIN_FOREGROUND_FIXTURE === '1' ? describe : describe.skip)('v6 participant foreground recovery', () => {
  it('reconnects a reserved voting round and persists the delayed creator acknowledgement in the same iOS process', async () => {
    const pool = randomBytes(16).toString('hex');
    const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const wire = [];
    let backgrounded = false;
    let failure;
    server.on('connection', socket => {
      const connection = { messages: [], backgrounded };
      wire.push(connection);
      socket.on('message', bytes => {
        try {
          const [kind, item, filter] = JSON.parse(bytes.toString());
          if (kind === 'REQ') {
            assert.deepEqual(filter.authors, [testPub(2), testPub(9)]);
            assert.deepEqual(filter['#p'], [testPub(9)]);
            if (connection.backgrounded) {
              const ack = { type: 'vote_ack', n: 1, vote_id: voteId, token_hash: tokenHash(pool), status: 'recorded', accept: false };
              const event = signEvent(
                {
                  kind: 2023,
                  created_at: Math.floor(Date.now() / 1000),
                  tags: [['p', testPub(9)]],
                  content: encrypt(JSON.stringify(ack), conversationKey(testKey(2), testPub(9)), randomBytes(32)),
                },
                testKey(2),
                randomBytes(32),
              );
              socket.send(JSON.stringify(['EVENT', item, event]));
            }
            socket.send(JSON.stringify(['EOSE', item]));
          } else if (kind === 'EVENT') {
            assert(verifyEvent(item));
            assert.equal(item.pubkey, testPub(9));
            const body = JSON.parse(decrypt(item.content, conversationKey(testKey(9), testPub(9))));
            assert.equal(body.token_hash, tokenHash(pool));
            if (body.type === 'vote') {
              assert.equal(body.vote_id, voteId);
              assert.equal(body.accept, false);
              assert.equal(body.mac, memberMac(pool, 'vote', voteId, false));
            } else {
              assert.equal(body.type, 'sync');
              assert.equal(body.mac, memberMac(pool, 'sync', body.at));
            }
            connection.messages.push(body.type);
            socket.send(JSON.stringify(['OK', item.id, true]));
          } else assert.equal(kind, 'CLOSE');
        } catch (error) {
          failure = error;
          socket.close();
        }
      });
    });
    async function until(check) {
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        if (failure) throw failure;
        if (check()) return;
        await sleep(200);
      }
      throw new Error('Timed out waiting for participant messages ' + JSON.stringify(wire));
    }
    const result = element(by.id('KilojoinForegroundResult'));
    try {
      await device.launchApp({
        newInstance: true,
        launchArgs: { KilojoinTestPool: pool, KilojoinTestPort: String(server.address().port), detoxEnableSynchronization: 0 },
      });
      await until(() => wire[0]?.messages.includes('vote'));
      assert.equal(wire.length, 1);
      const { label } = await result.getAttributes();
      assert.match(label, /^ready [a-f0-9]{32}$/);
      await device.sendToHome();
      backgrounded = true;
      await device.launchApp({ newInstance: false });
      await until(() => wire[1]?.messages.includes('sync'));
      await waitFor(result).toHaveText(label.replace('ready ', 'recovered ')).withTimeout(15000);
      assert.equal(wire.length, 2);
      assert.equal(wire[1].backgrounded, true);
      assert.ifError(failure);
    } finally {
      await device.terminateApp().finally(async () => {
        for (const socket of server.clients) socket.terminate();
        await new Promise(resolve => server.close(resolve));
      });
    }
  });
});
