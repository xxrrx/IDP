import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function escapeLabel(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

function createTelemetry(version) {
  const identity = {
    app: process.env.APP_NAME || 'local-app',
    service: 'app',
    environment: process.env.APP_ENVIRONMENT || 'development',
    version,
  };
  const labels = Object.entries(identity)
    .map(([key, value]) => `${key}="${escapeLabel(value)}"`)
    .join(',');
  const observations = new Map([
    ['500', { count: 0, sum: 0, buckets: buckets.map(() => 0) }],
  ]);
  return {
    identity,
    observe(status, seconds) {
      const key = String(status);
      const value = observations.get(key) || {
        count: 0,
        sum: 0,
        buckets: buckets.map(() => 0),
      };
      value.count += 1;
      value.sum += seconds;
      buckets.forEach((bound, index) => {
        if (seconds <= bound) value.buckets[index] += 1;
      });
      observations.set(key, value);
    },
    render() {
      const lines = [
        '# HELP http_requests_total Application HTTP requests excluding health probes.',
        '# TYPE http_requests_total counter',
      ];
      for (const [status, value] of observations) {
        lines.push(`http_requests_total{${labels},status="${status}"} ${value.count}`);
      }
      lines.push(
        '# HELP http_request_duration_seconds Application HTTP request duration.',
        '# TYPE http_request_duration_seconds histogram',
      );
      for (const [status, value] of observations) {
        const scoped = `${labels},status="${status}"`;
        buckets.forEach((bound, index) => {
          lines.push(`http_request_duration_seconds_bucket{${scoped},le="${bound}"} ${value.buckets[index]}`);
        });
        lines.push(`http_request_duration_seconds_bucket{${scoped},le="+Inf"} ${value.count}`);
        lines.push(`http_request_duration_seconds_sum{${scoped}} ${value.sum}`);
        lines.push(`http_request_duration_seconds_count{${scoped}} ${value.count}`);
      }
      return `${lines.join('\n')}\n`;
    },
  };
}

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

export function createServers({
  version = process.env.APP_VERSION || 'dev',
  logger = log,
} = {}) {
  const telemetry = createTelemetry(version);
  const app = http.createServer((request, response) => {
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
      ...telemetry.identity,
      requestId,
      method: request.method,
      status,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
    });
    if (request.url !== '/health') {
      telemetry.observe(status, (performance.now() - started) / 1000);
    }
  });
  const metrics = http.createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') {
      response.writeHead(404).end();
      return;
    }
    const body = Buffer.from(telemetry.render());
    response.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'content-length': body.length,
    });
    response.end(body);
  });
  return { app, metrics };
}

export function createServer(options) {
  return createServers(options).app;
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
  const metricsPort = Number(process.env.METRICS_PORT || 9090);
  if (!Number.isInteger(metricsPort) ||
    (metricsPort < 1 && !(metricsPort === 0 && process.env.NODE_ENV === 'test')) ||
    metricsPort > 65535 || (metricsPort !== 0 && metricsPort === port)) {
    throw new Error('METRICS_PORT must differ from PORT and be between 1 and 65535');
  }
  const { app: server, metrics } = createServers({ logger });
  server.listen(port, '0.0.0.0', () => {
    logger('started', {
      port: server.address().port,
      version: process.env.APP_VERSION || 'dev',
    });
  });
  metrics.listen(metricsPort, '0.0.0.0');
  let stopping = false;
  const stop = signal => {
    if (stopping) return;
    stopping = true;
    logger('stopping', { signal });
    const deadline = setTimeout(() => {
      logger('shutdown_timeout');
      process.exit(1);
    }, 5000);
    metrics.close();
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
