import { TelemetryAdapters } from './aiOps';
import type { PortalProject } from './portalRegistry';

describe('TelemetryAdapters resource metrics', () => {
  it('uses fixed namespace/container queries and source sample timestamps', async () => {
    const seen: string[] = [];
    const sourceTimestamp = Date.parse('2026-10-23T08:59:30Z') / 1000;
    const request = jest.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      const query = url.searchParams.get('query') ?? '';
      seen.push(query);
      return new Response(
        JSON.stringify({
          status: 'success',
          data: {
            result: [
              {
                value: [
                  sourceTimestamp,
                  query.startsWith('max(timestamp(')
                    ? String(sourceTimestamp)
                    : '1.5',
                ],
              },
            ],
          },
        }),
        { status: 200 },
      );
    });
    const adapters = new TelemetryAdapters({
      prometheusUrl: 'http://prometheus:9090',
      request: request as typeof fetch,
    });
    const project = {
      appName: 'orders',
      namespace: 'demo-orders',
      environment: 'development',
      services: ['api'],
    } as PortalProject;

    const evidence = await adapters.collect(project, {
      service: 'api',
      environment: 'development',
      start: '2026-10-23T08:00:00.000Z',
      end: '2026-10-23T09:00:00.000Z',
    });

    expect(evidence.find(item => item.id === 'cpu-usage')).toMatchObject({
      source: 'prometheus',
      state: 'available',
      value: 1.5,
      unit: 'cores',
      timestamp: '2026-10-23T08:59:30.000Z',
    });
    expect(
      evidence.find(item => item.id === 'memory-working-set'),
    ).toMatchObject({
      source: 'prometheus',
      state: 'available',
      value: 1.5,
      unit: 'bytes',
      timestamp: '2026-10-23T08:59:30.000Z',
    });
    expect(seen).toContain(
      'sum(rate(container_cpu_usage_seconds_total{namespace="demo-orders",container="api",image!=""}[3600s]))',
    );
    expect(seen).toContain(
      'sum(container_memory_working_set_bytes{namespace="demo-orders",container="api",image!=""})',
    );
  });
});
