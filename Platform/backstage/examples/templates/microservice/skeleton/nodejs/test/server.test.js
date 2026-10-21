import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, test } from 'node:test';
import { createServers } from '../src/server.js';

const { app: server, metrics } = createServers();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
metrics.listen(0, '127.0.0.1');
await once(metrics, 'listening');
after(() => {
  server.close();
  metrics.close();
});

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

test('private metrics expose bounded app labels and request histogram', async () => {
  const address = metrics.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/metrics`);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(
    body,
    /http_requests_total\{app="[^\"]+",service="[^\"]+",environment="[^\"]+",version="[^\"]+",status="200"\} 1/,
  );
  assert.match(
    body,
    /http_request_duration_seconds_bucket\{[^\n]*le="\+Inf"\} 1/,
  );
  assert.match(body, /status="404"\} 1/);
  assert.match(body, /status="500"\} 0/);
});
