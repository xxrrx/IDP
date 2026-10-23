import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { createServer, createServers } from '../src/server.js';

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
    env: { ...process.env, NODE_ENV: 'test', PORT: '0', METRICS_PORT: '0' },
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

test('metrics count application requests, exclude probes and carry the source version', async () => {
  const { app, metrics } = createServers({ version: 'test-sha', logger: () => {} });
  app.listen(0, '127.0.0.1');
  metrics.listen(0, '127.0.0.1');
  await Promise.all([once(app, 'listening'), once(metrics, 'listening')]);
  try {
    const appBase = `http://127.0.0.1:${app.address().port}`;
    const metricsBase = `http://127.0.0.1:${metrics.address().port}`;
    await fetch(`${appBase}/health`);
    await fetch(`${appBase}/`);
    await fetch(`${appBase}/missing?token=never-log-this`);
    const response = await fetch(`${metricsBase}/metrics`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /http_requests_total\{[^\n]*service="app"[^\n]*version="test-sha"[^\n]*status="200"\} 1/);
    assert.match(body, /http_requests_total\{[^\n]*status="404"\} 1/);
    assert.match(body, /http_requests_total\{[^\n]*status="500"\} 0/);
    assert.match(body, /http_request_duration_seconds_bucket\{/);
    assert.doesNotMatch(body, /never-log-this/);
  } finally {
    app.close();
    metrics.close();
  }
});
