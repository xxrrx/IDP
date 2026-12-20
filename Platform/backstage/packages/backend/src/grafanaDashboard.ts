import { runtimeKind } from './runtimeConfig';

export type GrafanaTarget = { path: string; variable: string; value: string };

/**
 * Chooses the Grafana dashboard for a project. Monolithic apps run as Docker
 * containers and have no Kubernetes namespace, so they must not use the
 * Microservices / K3s dashboard. The kind comes from the catalog annotation
 * `portal.doan.dev/delivery`, never from the request.
 */
export function grafanaTarget(
  annotations: Record<string, string> | undefined,
  project: { appName: string; namespace: string },
): GrafanaTarget & { kind: 'monolithic' | 'microservice' } {
  if (runtimeKind(annotations) === 'monolithic') {
    return {
      kind: 'monolithic',
      path: '/d/monolithic-docker/monolithic-docker',
      variable: 'var-app',
      value: project.appName,
    };
  }
  return {
    kind: 'microservice',
    path: '/d/microservices-k3s/microservices-k3s',
    variable: 'var-namespace',
    value: project.namespace,
  };
}
