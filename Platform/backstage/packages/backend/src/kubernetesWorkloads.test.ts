import { KubernetesWorkloadReader } from './kubernetesWorkloads';
import type { PortalProject } from './portalRegistry';

const project = {
  appName: 'orders',
  namespace: 'demo-orders',
  services: ['api'],
} as PortalProject;

const pods = JSON.stringify({ items: [
  {
    metadata: { name: 'orders-api-abc', labels: { 'app.kubernetes.io/name': 'orders-api' } },
    spec: { containers: [{ name: 'api' }] },
    status: { phase: 'Running', containerStatuses: [{ name: 'api', ready: true, restartCount: 2 }] },
  },
  {
    metadata: { name: 'orders-worker-def', labels: { 'app.kubernetes.io/name': 'orders-worker' } },
    spec: { containers: [{ name: 'worker' }] },
  },
] });
const deployments = JSON.stringify({ items: [
  {
    metadata: { name: 'orders-api', labels: { 'app.kubernetes.io/name': 'orders-api' } },
    spec: { replicas: 2 }, status: { readyReplicas: 1, availableReplicas: 1 },
  },
] });

describe('KubernetesWorkloadReader', () => {
  const request = jest.fn(async (path: string) => {
    if (path.includes('/pods?')) return pods;
    if (path.includes('/deployments?')) return deployments;
    if (path.includes('/pods/orders-api-abc/log?')) return 'healthy\ntoken=secret-value\n';
    throw new Error('Unexpected Kubernetes path');
  });
  const reader = new KubernetesWorkloadReader({
    url: 'https://k3s:6443', tokenFile: '/unused', caFile: '/unused', request,
  });

  beforeEach(() => request.mockClear());

  it('reads only the project namespace and selected service', async () => {
    const result = await reader.overview(project, 'api');
    expect(result.namespace).toBe('demo-orders');
    expect(result.deployments).toEqual([{ name: 'orders-api', desired: 2, ready: 1, available: 1 }]);
    expect(result.pods).toEqual([{ name: 'orders-api-abc', phase: 'Running', reason: '', containers: [{ name: 'api', ready: true, restarts: 2 }] }]);
    expect(request).toHaveBeenCalledTimes(2);
    for (const [path] of request.mock.calls) expect(path).toContain('/namespaces/demo-orders/');
  });

  it('denies unknown services and malformed project namespaces before any Kubernetes request', async () => {
    await expect(reader.overview(project, 'worker')).rejects.toThrow('Service access denied');
    await expect(reader.overview({ ...project, namespace: 'argocd' }, 'api')).rejects.toThrow('Invalid project namespace');
    expect(request).not.toHaveBeenCalled();
  });

  it('does not read logs of a pod from another service', async () => {
    await expect(reader.logs(project, 'api', 'orders-worker-def')).rejects.toThrow('Pod access denied');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('redacts sensitive log text and reads only a listed service pod', async () => {
    const result = await reader.logs(project, 'api', 'orders-api-abc');
    expect(result.lines).toContain('healthy');
    expect(result.lines).not.toContain('secret-value');
    expect(result.lines).toContain('[REDACTED]');
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0]).toContain('/namespaces/demo-orders/pods/orders-api-abc/log?');
  });
});
