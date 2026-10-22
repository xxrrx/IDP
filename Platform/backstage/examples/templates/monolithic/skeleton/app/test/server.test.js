import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { createServer } from '../src/server.js';

const logs = [];
const server = createServer({
  version: 'test-sha',
  logger: (event, fields) => logs.push({ event, ...fields }),
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const base = `http://127.0.0.1:${server.address().port}`;

test('health, version and unknown route expose only expected fields', async () => {
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const version = await fetch(`${base}/version`);
  assert.equal(version.status, 200);
  assert.deepEqual(await version.json(), { version: 'test-sha' });
  const missing = await fetch(`${base}/missing?token=never-log-this`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'not found' });
  assert.equal(
    logs.some(entry => JSON.stringify(entry).includes('never-log-this')),
    false,
  );
  assert.equal(
    logs.every(
      entry =>
        entry.event === 'http_request' && typeof entry.requestId === 'string',
    ),
    true,
  );
});

test('SIGTERM drains the HTTP server and exits cleanly', async () => {
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, NODE_ENV: 'test', PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('server did not start')),
      5000,
    );
    child.stdout.on('data', () => {
      if (output.includes('"event":"started"')) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  child.kill('SIGTERM');
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.match(output, /"event":"stopped"/);
});
