import { KubernetesWorkloadReader } from './kubernetesWorkloads';
import type { PortalProject } from './portalRegistry';

const project = {
  appName: 'orders',
  namespace: 'demo-orders',
  services: ['api'],
} as PortalProject;

const pods = JSON.stringify({
  items: [
    {
      metadata: {
        name: 'orders-api-abc',
        labels: { 'app.kubernetes.io/name': 'orders-api' },
        creationTimestamp: '2026-10-23T08:00:00Z',
      },
      spec: { containers: [{ name: 'api' }] },
      status: {
        phase: 'Running',
        startTime: '2026-10-23T08:00:03Z',
        containerStatuses: [
          {
            name: 'api',
            ready: true,
            restartCount: 2,
            image: 'docker.io/platform/orders-api:abc123',
            imageID: 'docker-pullable://platform/orders-api@sha256:1234',
          },
        ],
      },
    },
    {
      metadata: {
        name: 'orders-worker-def',
        labels: { 'app.kubernetes.io/name': 'orders-worker' },
      },
      spec: { containers: [{ name: 'worker' }] },
    },
  ],
});
const deployments = JSON.stringify({
  items: [
    {
      metadata: {
        name: 'orders-api',
        labels: { 'app.kubernetes.io/name': 'orders-api' },
        creationTimestamp: '2026-10-23T07:55:00Z',
        generation: 4,
      },
      spec: {
        replicas: 2,
        template: {
          spec: {
            containers: [
              { name: 'api', image: 'docker.io/platform/orders-api:abc123' },
            ],
          },
        },
      },
      status: {
        readyReplicas: 1,
        availableReplicas: 1,
        observedGeneration: 4,
        conditions: [
          { lastUpdateTime: '2026-10-23T08:00:04Z' },
          { lastUpdateTime: '2026-10-23T08:00:07Z' },
        ],
      },
    },
  ],
});

describe('KubernetesWorkloadReader', () => {
  const request = jest.fn(async (path: string) => {
    if (path.includes('/pods?')) return pods;
    if (path.includes('/deployments?')) return deployments;
    if (path.includes('/pods/orders-api-abc/log?'))
      return 'healthy\ntoken=secret-value\n';
    throw new Error('Unexpected Kubernetes path');
  });
  const reader = new KubernetesWorkloadReader({
    url: 'https://k3s:6443',
    tokenFile: '/unused',
    caFile: '/unused',
    request,
  });

  beforeEach(() => request.mockClear());

  it('reads only the project namespace and selected service', async () => {
    const result = await reader.overview(project, 'api');
    expect(result.namespace).toBe('demo-orders');
    expect(result.deployments).toEqual([
      {
        name: 'orders-api',
        desired: 2,
        ready: 1,
        available: 1,
        image: 'docker.io/platform/orders-api:abc123',
        generation: 4,
        observedGeneration: 4,
        createdAt: '2026-10-23T07:55:00Z',
        updatedAt: '2026-10-23T08:00:07Z',
      },
    ]);
    expect(result.pods).toEqual([
      {
        name: 'orders-api-abc',
        phase: 'Running',
        reason: '',
        createdAt: '2026-10-23T08:00:00Z',
        startedAt: '2026-10-23T08:00:03Z',
        containers: [
          {
            name: 'api',
            ready: true,
            restarts: 2,
            image: 'docker.io/platform/orders-api:abc123',
            imageId: 'docker-pullable://platform/orders-api@sha256:1234',
          },
        ],
      },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
    for (const [path] of request.mock.calls)
      expect(path).toContain('/namespaces/demo-orders/');
  });

  it('denies unknown services and malformed project namespaces before any Kubernetes request', async () => {
    await expect(reader.overview(project, 'worker')).rejects.toThrow(
      'Service access denied',
    );
    await expect(
      reader.overview({ ...project, namespace: 'argocd' }, 'api'),
    ).rejects.toThrow('Invalid project namespace');
    expect(request).not.toHaveBeenCalled();
  });

  it('does not read logs of a pod from another service', async () => {
    await expect(
      reader.logs(project, 'api', 'orders-worker-def'),
    ).rejects.toThrow('Pod access denied');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('redacts sensitive log text and reads only a listed service pod', async () => {
    const result = await reader.logs(project, 'api', 'orders-api-abc');
    expect(result.lines).toContain('healthy');
    expect(result.lines).not.toContain('secret-value');
    expect(result.lines).toContain('[REDACTED]');
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0]).toContain(
      '/namespaces/demo-orders/pods/orders-api-abc/log?',
    );
  });

  it('reports a terminated container reason between CrashLoopBackOff waits', async () => {
    const terminatedPods = JSON.stringify({
      items: [
        {
          metadata: {
            name: 'orders-api-crashing',
            labels: { 'app.kubernetes.io/name': 'orders-api' },
          },
          spec: { containers: [{ name: 'api' }] },
          status: {
            phase: 'Running',
            reason: '',
            containerStatuses: [
              {
                name: 'api',
                ready: false,
                restartCount: 2,
                state: { terminated: { reason: 'Error' } },
              },
            ],
          },
        },
      ],
    });
    const terminatedReader = new KubernetesWorkloadReader({
      url: 'https://k3s:6443',
      tokenFile: '/unused',
      caFile: '/unused',
      request: async path =>
        path.includes('/pods?') ? terminatedPods : deployments,
    });
    const result = await terminatedReader.overview(project, 'api');
    expect(result.pods[0]).toMatchObject({ reason: 'Error' });
  });

  it('returns bounded deployment and service workload event evidence', async () => {
    const eventItems = Array.from({ length: 52 }, (_, index) => ({
      involvedObject: { kind: 'Pod', name: 'orders-api-abc' },
      type: index === 51 ? 'Warning' : 'Normal',
      reason: index === 51 ? 'BackOff' : 'Pulled',
      message:
        index === 51 ? 'token=synthetic-secret' : `image pulled ${index}`,
      lastTimestamp: `2026-10-23T08:10:${String(index % 60).padStart(2, '0')}Z`,
    }));
    eventItems.push({
      involvedObject: { kind: 'Pod', name: 'orders-worker-def' },
      type: 'Warning',
      reason: 'Failed',
      message: 'must not cross service boundary',
      lastTimestamp: '2026-10-23T08:10:59Z',
    });
    const evidenceRequest = jest.fn(async (path: string) => {
      if (path.includes('/pods?')) return pods;
      if (path.includes('/deployments?')) return deployments;
      if (path.includes('/events?'))
        return JSON.stringify({ items: eventItems });
      throw new Error('Unexpected Kubernetes path');
    });
    const evidenceReader = new KubernetesWorkloadReader({
      url: 'https://k3s:6443',
      tokenFile: '/unused',
      caFile: '/unused',
      secrets: ['synthetic-secret'],
      request: evidenceRequest,
    });

    const result = await evidenceReader.evidence(project, {
      service: 'api',
      environment: 'development',
      start: '2026-10-23T08:00:00.000Z',
      end: '2026-10-23T09:00:00.000Z',
    });

    expect(result[0]).toMatchObject({
      id: 'deployment',
      source: 'kubernetes',
      state: 'available',
      value: 4,
      timestamp: '2026-10-23T08:00:07Z',
    });
    expect(result[0].samples?.[0]).toContain('abc123');
    expect(result[1]).toMatchObject({
      id: 'workload-events',
      source: 'kubernetes',
      state: 'available',
      value: 52,
      truncated: true,
    });
    expect(result[1].samples).toHaveLength(50);
    expect(result[1].samples?.join('\n')).not.toContain('cross service');
    expect(result[1].samples?.join('\n')).not.toContain('synthetic-secret');
    expect(result[1].samples?.join('\n')).toContain('[REDACTED]');
    expect(evidenceRequest).toHaveBeenCalledTimes(3);
  });

  it('marks Kubernetes evidence unavailable without exposing source errors', async () => {
    const failing = new KubernetesWorkloadReader({
      url: 'https://k3s:6443',
      tokenFile: '/unused',
      caFile: '/unused',
      request: async () => {
        throw new Error('Bearer secret must not escape');
      },
    });
    const result = await failing.evidence(project, {
      service: 'api',
      environment: 'development',
      start: '2026-10-23T08:00:00.000Z',
      end: '2026-10-23T09:00:00.000Z',
    });
    expect(result.map(item => item.state)).toEqual([
      'unavailable',
      'unavailable',
    ]);
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});
