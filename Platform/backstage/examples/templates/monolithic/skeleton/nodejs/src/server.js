import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

function log(event, fields = {}) {
  process.stdout.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      severity: 'info',
      event,
      ...fields,
    })}\n`,
  );
}

export function createServer({
  version = process.env.APP_VERSION || 'dev',
  logger = log,
} = {}) {
  return http.createServer((request, response) => {
    const started = performance.now();
    const requestId = randomUUID();
    let status;
    let body;
    let contentType;
    if (request.method === 'GET' && request.url === '/') {
      status = 200;
      body = Buffer.from('Đang chạy ứng dụng Monolithic', 'utf8');
      contentType = 'text/plain; charset=utf-8';
    } else if (request.method === 'GET' && request.url === '/health') {
      status = 200;
      body = Buffer.from(JSON.stringify({ status: 'ok' }));
      contentType = 'application/json';
    } else if (request.method === 'GET' && request.url === '/version') {
      status = 200;
      body = Buffer.from(JSON.stringify({ version }));
      contentType = 'application/json';
    } else {
      status = 404;
      body = Buffer.from(JSON.stringify({ error: 'not found' }));
      contentType = 'application/json';
    }
    response.writeHead(status, {
      'content-type': contentType,
      'content-length': body.length,
      'x-request-id': requestId,
    });
    response.end(body);
    logger('http_request', {
      requestId,
      method: request.method,
      status,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
    });
  });
}

export function startServer({
  port = Number(process.env.PORT || 8080),
  logger = log,
} = {}) {
  if (
    !Number.isInteger(port) ||
    (port < 1 && !(port === 0 && process.env.NODE_ENV === 'test')) ||
    port > 65535
  ) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const server = createServer({ logger });
  server.listen(port, '0.0.0.0', () => {
    logger('started', {
      port: server.address().port,
      version: process.env.APP_VERSION || 'dev',
    });
  });
  let stopping = false;
  const stop = signal => {
    if (stopping) return;
    stopping = true;
    logger('stopping', { signal });
    const deadline = setTimeout(() => {
      logger('shutdown_timeout');
      process.exit(1);
    }, 5000);
    server.close(() => {
      clearTimeout(deadline);
      logger('stopped');
      process.exitCode = 0;
    });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  startServer();
}
