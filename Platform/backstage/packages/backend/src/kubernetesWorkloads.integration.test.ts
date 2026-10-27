import { readFileSync } from 'node:fs';
import { KubernetesWorkloadReader } from './kubernetesWorkloads';
import type { PortalProject } from './portalRegistry';

const url = process.env.KUBERNETES_WORKLOAD_TEST_URL;
const tokenFile = process.env.KUBERNETES_WORKLOAD_TEST_TOKEN_FILE;
const caFile = process.env.KUBERNETES_WORKLOAD_TEST_CA_FILE;
const expectedImage = process.env.KUBERNETES_WORKLOAD_TEST_IMAGE;
const fixtureCase = process.env.KUBERNETES_WORKLOAD_TEST_CASE;
const integration =
  url && tokenFile && caFile && expectedImage && fixtureCase
    ? describe
    : describe.skip;

const project = {
  appName: 'incident',
  namespace: 'demo-incident',
  environment: 'development',
  services: ['api'],
} as PortalProject;

integration('KubernetesWorkloadReader bad rollout fixture', () => {
  it(`collects bounded ${fixtureCase} workload evidence`, async () => {
    const reader = new KubernetesWorkloadReader({
      url: url!,
      tokenFile: tokenFile!,
      caFile: caFile!,
    });
    const overview = await reader.overview(project, 'api');
    expect(overview.deployments).toHaveLength(1);
    expect(overview.deployments[0].image).toBe(expectedImage);
    expect(overview.pods.length).toBeGreaterThan(0);
    expect(JSON.stringify(overview)).not.toContain('incident-worker');

    const end = new Date();
    const start = new Date(end.getTime() - 10 * 60_000);
    const evidence = await reader.evidence(project, {
      service: 'api',
      environment: 'development',
      start: start.toISOString(),
      end: end.toISOString(),
    });
    expect(evidence[0]).toMatchObject({
      id: 'deployment',
      state: 'available',
    });
    expect(evidence[0].samples?.[0]).toContain(expectedImage);
    expect(evidence[0].samples?.[0]).not.toContain('incident-worker');

    if (fixtureCase === 'bad') {
      expect(overview.deployments[0]).toMatchObject({ ready: 0, available: 0 });
      expect(
        overview.pods.some(pod =>
          pod.containers.some(container => container.restarts > 0),
        ),
      ).toBe(true);
      expect(
        overview.pods.some(pod =>
          ['CrashLoopBackOff', 'Error'].includes(pod.reason),
        ),
      ).toBe(true);
      expect(evidence[1].state).toBe('available');
      expect(evidence[1].samples?.join('\n')).toMatch(/BackOff|Failed|Killing/);
    } else {
      expect(overview.deployments[0]).toMatchObject({ ready: 1, available: 1 });
      expect(
        overview.pods.every(pod =>
          pod.containers.every(
            container => container.ready && container.restarts === 0,
          ),
        ),
      ).toBe(true);
    }

    for (const sample of evidence[1].samples ?? []) {
      const event = JSON.parse(sample) as { timestamp: string; name: string };
      expect(Date.parse(event.timestamp)).toBeGreaterThanOrEqual(start.getTime());
      expect(Date.parse(event.timestamp)).toBeLessThanOrEqual(end.getTime());
      expect(event.name).toMatch(/^incident-api/);
    }
    expect(readFileSync(tokenFile!, 'utf8').trim()).not.toBe('');
  });
});
