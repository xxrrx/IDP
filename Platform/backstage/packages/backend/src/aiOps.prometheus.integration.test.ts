import { TelemetryAdapters } from './aiOps';
import type { PortalProject } from './portalRegistry';

const prometheusUrl = process.env.AI_OPS_PROMETHEUS_TEST_URL;
const integration = prometheusUrl ? describe : describe.skip;

integration('TelemetryAdapters with real Prometheus', () => {
  it('collects healthy template metrics and preserves missing resource states', async () => {
    const end = new Date();
    const start = new Date(end.getTime() - 30_000);
    const evidence = await new TelemetryAdapters({ prometheusUrl: prometheusUrl! }).collect(
      {
        appName: 'fixture-app',
        namespace: 'demo-fixture-app',
        environment: 'development',
        services: ['api'],
      } as PortalProject,
      {
        service: 'api',
        environment: 'development',
        start: start.toISOString(),
        end: end.toISOString(),
      },
    );

    expect(evidence.find(item => item.id === 'requests')).toMatchObject({
      state: 'available',
    });
    expect(evidence.find(item => item.id === 'errors')).toMatchObject({
      state: 'available',
      value: 0,
    });
    expect(evidence.find(item => item.id === 'latency-p95')).toMatchObject({
      state: 'available',
    });
    for (const id of ['restarts', 'cpu-usage', 'memory-working-set']) {
      expect(evidence.find(item => item.id === id)).toMatchObject({
        state: 'missing',
      });
    }
  });
});
