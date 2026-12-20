import { grafanaTarget } from './grafanaDashboard';

const project = { appName: 'shop', namespace: 'demo-shop' };

describe('grafanaTarget', () => {
  it('uses the Docker dashboard for Monolithic apps', () => {
    expect(
      grafanaTarget({ 'portal.doan.dev/delivery': 'monolithic' }, project),
    ).toEqual({
      kind: 'monolithic',
      path: '/d/monolithic-docker/monolithic-docker',
      variable: 'var-app',
      value: 'shop',
    });
  });

  it('uses the K3s dashboard for Microservice apps', () => {
    expect(grafanaTarget({}, project)).toEqual({
      kind: 'microservice',
      path: '/d/microservices-k3s/microservices-k3s',
      variable: 'var-namespace',
      value: 'demo-shop',
    });
    expect(grafanaTarget(undefined, project).kind).toBe('microservice');
  });
});
