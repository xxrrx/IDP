import http from 'node:http';
import { performance } from 'node:perf_hooks';

const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function escapeLabel(value) {
  return String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n');
}

export function createServers() {
  // A zero 5xx series makes "no errors" distinguishable from no scrape.
  const observations = new Map([
    [
      '500',
      {
        count: 0,
        sum: 0,
        buckets: buckets.map(() => 0),
      },
    ],
  ]);
  const identity = {
    app: process.env.APP_NAME || '${{ values.appName }}',
    service: process.env.SERVICE_NAME || '${{ values.serviceName }}',
    environment: process.env.APP_ENVIRONMENT || '${{ values.environment }}',
    version: process.env.APP_VERSION || 'unknown',
  };
  const labels = Object.entries(identity)
    .map(([key, value]) => `${key}="${escapeLabel(value)}"`)
    .join(',');

  function observe(status, seconds) {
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
  }

  const app = http.createServer((request, response) => {
    const started = performance.now();
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Đang chạy runtime Node.js');
    } else if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok' }));
    } else {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
    }
    if (request.url !== '/health') {
      observe(response.statusCode, (performance.now() - started) / 1000);
    }
  });

  const metrics = http.createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') {
      response.writeHead(404).end();
      return;
    }
    const lines = [
      '# HELP http_requests_total Application HTTP requests excluding health probes.',
      '# TYPE http_requests_total counter',
    ];
    for (const [status, value] of observations) {
      lines.push(
        `http_requests_total{${labels},status="${status}"} ${value.count}`,
      );
    }
    lines.push(
      '# HELP http_request_duration_seconds Application HTTP request duration.',
      '# TYPE http_request_duration_seconds histogram',
    );
    for (const [status, value] of observations) {
      const sampleLabels = `${labels},status="${status}"`;
      buckets.forEach((bound, index) => {
        lines.push(
          `http_request_duration_seconds_bucket{${sampleLabels},le="${bound}"} ${value.buckets[index]}`,
        );
      });
      lines.push(
        `http_request_duration_seconds_bucket{${sampleLabels},le="+Inf"} ${value.count}`,
      );
      lines.push(
        `http_request_duration_seconds_sum{${sampleLabels}} ${value.sum}`,
      );
      lines.push(
        `http_request_duration_seconds_count{${sampleLabels}} ${value.count}`,
      );
    }
    response.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
    });
    response.end(`${lines.join('\n')}\n`);
  });
  return { app, metrics };
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  const { app, metrics } = createServers();
  app.listen(8080, '0.0.0.0');
  metrics.listen(9090, '0.0.0.0');
}
