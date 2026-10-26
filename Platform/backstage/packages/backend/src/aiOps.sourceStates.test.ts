import { TelemetryAdapters } from './aiOps';
import type { PortalProject } from './portalRegistry';

jest.setTimeout(12_000);

const project = {
  appName: 'fixture-app',
  namespace: 'demo-fixture-app',
  environment: 'development',
  services: ['api'],
} as PortalProject;
const end = '2026-10-25T12:00:00.000Z';
const input = {
  service: 'api',
  environment: 'development',
  start: '2026-10-25T11:55:00.000Z',
  end,
};

function prometheusResponse(value?: string, timestamp = Date.parse(end) / 1000) {
  return new Response(
    JSON.stringify({
      status: 'success',
      data: {
        result:
          value === undefined ? [] : [{ value: [timestamp, String(value)] }],
      },
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}

describe('TelemetryAdapters controlled source states', () => {
  it('distinguishes an available zero value from an empty series', async () => {
    const request = jest.fn(async (inputUrl: URL | RequestInfo) => {
      const query = new URL(String(inputUrl)).searchParams.get('query');
      return prometheusResponse(
        query?.includes('service="missing"')
          ? undefined
          : query?.startsWith('max(timestamp(')
            ? String(Date.parse(end) / 1000)
            : '0',
      );
    });
    const adapters = new TelemetryAdapters({
      prometheusUrl: 'http://prometheus.test',
      request: request as typeof fetch,
    });
    const available = await adapters.collect(project, input);
    expect(available.find(item => item.id === 'errors')).toMatchObject({
      state: 'available',
      value: 0,
    });

    const missing = await adapters.collect(project, {
      ...input,
      service: 'missing',
    });
    expect(missing.filter(item => item.source === 'prometheus')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'requests', state: 'missing' }),
        expect.objectContaining({ id: 'errors', state: 'missing' }),
        expect.objectContaining({ id: 'latency-p95', state: 'missing' }),
      ]),
    );
  });

  it('marks a finite value stale only from the old source sample timestamp', async () => {
    const oldTimestamp = Date.parse(end) / 1000 - 121;
    const request = jest.fn(async (inputUrl: URL | RequestInfo) => {
      const query = new URL(String(inputUrl)).searchParams.get('query');
      return prometheusResponse(
        query?.startsWith('max(timestamp(') ? String(oldTimestamp) : '0',
        oldTimestamp,
      );
    });
    const evidence = await new TelemetryAdapters({
      prometheusUrl: 'http://prometheus.test',
      request: request as typeof fetch,
    }).collect(project, input);
    expect(evidence.find(item => item.id === 'errors')).toMatchObject({
      state: 'stale',
      value: 0,
      timestamp: '2026-10-25T11:57:59.000Z',
    });
  });

  it('marks an invalid source response unavailable', async () => {
    const request = jest.fn(async () =>
      Promise.resolve(
        new Response('source unavailable', {
          status: 503,
          headers: { 'content-type': 'text/plain' },
        }),
      ),
    );
    const evidence = await new TelemetryAdapters({
      prometheusUrl: 'http://prometheus.test',
      request: request as typeof fetch,
    }).collect(project, input);
    expect(evidence.filter(item => item.source === 'prometheus')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'requests', state: 'unavailable' }),
        expect.objectContaining({ id: 'errors', state: 'unavailable' }),
      ]),
    );
  });

  it('aborts a source that never responds at the configured timeout', async () => {
    const request = jest.fn(
      async (_inputUrl: URL | RequestInfo, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('aborted')),
            { once: true },
          );
        }),
    );
    const started = Date.now();
    const evidence = await new TelemetryAdapters({
      prometheusUrl: 'http://prometheus.test',
      request: request as typeof fetch,
    }).collect(project, input);
    const elapsed = Date.now() - started;
    expect(evidence.filter(item => item.source === 'prometheus')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'requests', state: 'unavailable' }),
        expect.objectContaining({ id: 'errors', state: 'unavailable' }),
      ]),
    );
    expect(elapsed).toBeGreaterThanOrEqual(7_500);
    expect(elapsed).toBeLessThan(10_000);
  });
});
