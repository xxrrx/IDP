import http from 'node:http';
import { performance } from 'node:perf_hooks';

const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const observations = new Map(
  ['200', '500'].map(status => [
    status,
    { count: 0, sum: 0, buckets: buckets.map(() => 0) },
  ]),
);
const labels =
  'app="incident-fixture",service="api",environment="development",version="fixture-only"';

function observe(status, seconds) {
  const value = observations.get(String(status));
  value.count += 1;
  value.sum += seconds;
  buckets.forEach((bound, index) => {
    if (seconds <= bound) value.buckets[index] += 1;
  });
}

function finish(response, status, started, body) {
  response.writeHead(status, { 'content-type': 'text/plain' });
  response.end(body, () => observe(status, (performance.now() - started) / 1000));
}

http
  .createServer((request, response) => {
    const started = performance.now();
    if (request.url === '/health') {
      response.writeHead(200).end('ok');
    } else if (request.url === '/fixture/error') {
      finish(response, 500, started, 'fixture error');
    } else if (request.url === '/fixture/slow') {
      setTimeout(() => finish(response, 200, started, 'fixture slow'), 1000);
    } else {
      finish(response, 200, started, 'fixture healthy');
    }
  })
  .listen(8080, '0.0.0.0');

http
  .createServer((request, response) => {
    if (request.url !== '/metrics') {
      response.writeHead(404).end();
      return;
    }
    const lines = [
      '# TYPE http_requests_total counter',
      '# TYPE http_request_duration_seconds histogram',
    ];
    for (const [status, value] of observations) {
      const scoped = `${labels},status="${status}"`;
      lines.push(`http_requests_total{${scoped}} ${value.count}`);
      buckets.forEach((bound, index) =>
        lines.push(
          `http_request_duration_seconds_bucket{${scoped},le="${bound}"} ${value.buckets[index]}`,
        ),
      );
      lines.push(
        `http_request_duration_seconds_bucket{${scoped},le="+Inf"} ${value.count}`,
        `http_request_duration_seconds_sum{${scoped}} ${value.sum}`,
        `http_request_duration_seconds_count{${scoped}} ${value.count}`,
      );
    }
    response.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
    });
    response.end(`${lines.join('\n')}\n`);
  })
  .listen(9090, '0.0.0.0');
