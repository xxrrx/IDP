import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, test } from 'node:test';
import { createServer } from '../src/server.js';

const server = createServer().listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());

test('root shows the selected runtime', async () => {
  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/plain/);
  assert.equal(await response.text(), 'Đang chạy runtime Node.js');
});

test('health endpoint returns 200', async () => {
  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
});

test('unknown route returns 404', async () => {
  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/missing`);
  assert.equal(response.status, 404);
});
