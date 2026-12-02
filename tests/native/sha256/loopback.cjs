const net = require('node:net');
const readline = require('node:readline');
const bitcoin = require('bitcoinjs-lib');

const height = 961640;
const header = '00c0cd2f5020e5d6a59cf5acc8ab25e86ded4c3528c5216205ca01000000000000000000317c696ea6df187e55b05be2146a5afffa3d3f7d9c23c8cec147d52d9f8b3e0ea6a6776a3d35021742202ecb';
const transaction = new bitcoin.Transaction();
transaction.addInput(new Uint8Array(32).fill(7), 0);
transaction.addOutput(new Uint8Array([0x51]), 1234n);
transaction.setWitness(0, [bitcoin.script.signature.encode(new Uint8Array(64).fill(1), 1), new Uint8Array(33).fill(2)]);

async function startFixture() {
  const events = [];
  const sockets = new Set();
  let connections = 0;
  let interruptNextTip = false;
  let loseNextReply = false;
  const server = net.createServer(socket => {
    const connection = ++connections;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    readline.createInterface({ input: socket }).on('line', line => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      const { id, method, params } = request;
      const event = { connection, method };
      events.push(event);
      let result;
      if (method === 'server.version') result = ['synthetic fixture', '1.4'];
      else if (method === 'server.ping') result = null;
      else if (method === 'blockchain.block.header' && params[0] === height) result = header;
      else if (method === 'blockchain.headers.subscribe') {
        if (interruptNextTip) {
          interruptNextTip = false;
          event.outcome = 'dropped-tip';
          socket.destroy();
          return;
        }
        result = { height, hex: header };
      } else if (['blockchain.scripthash.get_history', 'blockchain.scripthash.get_mempool', 'blockchain.scripthash.listunspent'].includes(method)) {
        result = [];
      } else if (method === 'blockchain.scripthash.get_balance') {
        result = { confirmed: 0, unconfirmed: 0 };
      } else if (method === 'blockchain.transaction.broadcast' && params[0] === transaction.toHex()) {
        if (loseNextReply) {
          loseNextReply = false;
          event.outcome = 'dropped-reply';
          socket.destroy();
          return;
        }
        event.outcome = 'acknowledged';
        result = transaction.getId();
      } else {
        socket.write(JSON.stringify({ id, error: { code: -32602, message: 'Unsupported fixture request' } }) + '\n');
        return;
      }
      socket.write(JSON.stringify({ id, result }) + '\n');
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    port: server.address().port, events, hex: transaction.toHex(), txid: transaction.getId(),
    interruptTip() { interruptNextTip = true; },
    loseReply() { loseNextReply = true; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
module.exports = { startFixture };
