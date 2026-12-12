import http from 'http';
import { runNativeCommand } from '../e2e/native-command';

// A synchronous child call cannot complete this exchange: the parent must serve
// the fixture request while awaiting the child, as in the TLS qualification.
test('fixture server remains responsive during a native subprocess', async () => {
  const server = http.createServer((_request, response) => response.end('fixture-ready'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const script = `require('http').get('http://127.0.0.1:${server.address().port}', response => {
      response.pipe(process.stdout);
    }).on('error', () => process.exit(1));`;
    await expect(runNativeCommand(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 3000 })).resolves.toBe('fixture-ready');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('a stuck child is terminated and reports a timeout instead of success', async () => {
  await expect(
    runNativeCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { encoding: 'utf8', timeout: 100 }),
  ).rejects.toMatchObject({ code: 'ETIMEDOUT' });
});

test('nonzero child exit retains its code and diagnostics', async () => {
  await expect(
    runNativeCommand(process.execPath, ['-e', "process.stderr.write('native failure'); process.exit(7)"], {
      encoding: 'utf8',
      timeout: 3000,
    }),
  ).rejects.toMatchObject({ code: 7, stderr: 'native failure' });
});

test('spawn failure is not mislabeled as a retryable observation timeout', async () => {
  await expect(runNativeCommand('/nonexistent/redwallet-native-command', [], { timeout: 3000 })).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test.each([undefined, 0, -1, Infinity])('unbounded timeout %s is rejected', async timeout => {
  await expect(runNativeCommand(process.execPath, [], { timeout })).rejects.toThrow('positive timeout');
});
