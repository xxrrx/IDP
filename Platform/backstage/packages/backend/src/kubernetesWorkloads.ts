import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { InputError, NotAllowedError } from '@backstage/errors';
import type { PortalProject } from './portalRegistry';
import { redactTelemetry, type AnalysisInput, type Evidence } from './aiOps';

type Pod = {
  metadata?: {
    name?: string;
    labels?: Record<string, string>;
    creationTimestamp?: string;
  };
  spec?: { containers?: { name?: string }[] };
  status?: {
    phase?: string;
    reason?: string;
    startTime?: string;
    containerStatuses?: {
      name?: string;
      ready?: boolean;
      restartCount?: number;
      image?: string;
      imageID?: string;
      state?: {
        waiting?: { reason?: string };
        terminated?: { reason?: string };
      };
    }[];
  };
};
type Deployment = {
  metadata?: {
    name?: string;
    labels?: Record<string, string>;
    creationTimestamp?: string;
    generation?: number;
  };
  spec?: {
    replicas?: number;
    template?: { spec?: { containers?: { name?: string; image?: string }[] } };
  };
  status?: {
    availableReplicas?: number;
    readyReplicas?: number;
    observedGeneration?: number;
    conditions?: { lastUpdateTime?: string }[];
  };
};
type KubernetesEvent = {
  metadata?: { creationTimestamp?: string };
  involvedObject?: { kind?: string; name?: string };
  reason?: string;
  type?: string;
  message?: string;
  eventTime?: string;
  lastTimestamp?: string;
  firstTimestamp?: string;
  count?: number;
};

const dnsName = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const podName = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export class KubernetesWorkloadReader {
  constructor(
    private readonly options: {
      url: string;
      tokenFile: string;
      caFile: string;
      secrets?: string[];
      request?: (path: string, maxBytes: number) => Promise<string>;
    },
  ) {}

  private async get(path: string, maxBytes: number) {
    if (this.options.request) return this.options.request(path, maxBytes);
    const [token, ca] = await Promise.all([
      readFile(this.options.tokenFile, 'utf8'),
      readFile(this.options.caFile),
    ]);
    const url = new URL(path, this.options.url);
    if (url.protocol !== 'https:')
      throw new Error('Kubernetes API requires TLS');
    return new Promise<string>((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          method: 'GET',
          ca,
          headers: {
            Authorization: `Bearer ${token.trim()}`,
            Accept: 'application/json',
          },
          timeout: 8000,
        },
        response => {
          if (
            (response.statusCode ?? 500) < 200 ||
            (response.statusCode ?? 500) >= 300
          ) {
            response.resume();
            reject(new Error(`Kubernetes API returned ${response.statusCode}`));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              req.destroy(new Error('Kubernetes response exceeded size limit'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () =>
            resolve(Buffer.concat(chunks).toString('utf8')),
          );
          response.on('error', reject);
        },
      );
      req.on('timeout', () =>
        req.destroy(new Error('Kubernetes API timed out')),
      );
      req.on('error', reject);
      req.end();
    });
  }

  private validate(project: PortalProject, service: string) {
    if (
      !dnsName.test(project.appName) ||
      project.namespace !== `demo-${project.appName}`
    )
      throw new InputError('Invalid project namespace');
    if (!dnsName.test(service) || !project.services.includes(service))
      throw new NotAllowedError('Service access denied');
  }

  private async listPods(project: PortalProject) {
    const selector = encodeURIComponent(
      `app.kubernetes.io/part-of=${project.appName}`,
    );
    const body = await this.get(
      `/api/v1/namespaces/${project.namespace}/pods?labelSelector=${selector}`,
      1_048_576,
    );
    const parsed = JSON.parse(body) as { items?: Pod[] };
    if (!Array.isArray(parsed.items))
      throw new Error('Invalid Kubernetes pod list');
    return parsed.items;
  }

  async overview(project: PortalProject, service: string) {
    this.validate(project, service);
    const selector = encodeURIComponent(
      `app.kubernetes.io/part-of=${project.appName}`,
    );
    const [pods, deploymentBody] = await Promise.all([
      this.listPods(project),
      this.get(
        `/apis/apps/v1/namespaces/${project.namespace}/deployments?labelSelector=${selector}`,
        1_048_576,
      ),
    ]);
    const deployments = JSON.parse(deploymentBody) as { items?: Deployment[] };
    if (!Array.isArray(deployments.items))
      throw new Error('Invalid Kubernetes deployment list');
    const label = `${project.appName}-${service}`;
    return {
      observedAt: new Date().toISOString(),
      appName: project.appName,
      service,
      namespace: project.namespace,
      deployments: deployments.items
        .filter(
          item => item.metadata?.labels?.['app.kubernetes.io/name'] === label,
        )
        .map(item => {
          const container =
            item.spec?.template?.spec?.containers?.find(
              candidate => candidate.name === service,
            ) ?? item.spec?.template?.spec?.containers?.[0];
          const updatedAt = (item.status?.conditions ?? [])
            .map(condition => condition.lastUpdateTime)
            .filter((value): value is string => Boolean(value))
            .sort()
            .at(-1);
          return {
            name: item.metadata?.name ?? '',
            desired: item.spec?.replicas ?? 1,
            ready: item.status?.readyReplicas ?? 0,
            available: item.status?.availableReplicas ?? 0,
            image: container?.image ?? '',
            generation: item.metadata?.generation ?? 0,
            observedGeneration: item.status?.observedGeneration ?? 0,
            createdAt: item.metadata?.creationTimestamp ?? '',
            updatedAt: updatedAt ?? '',
          };
        }),
      pods: pods
        .filter(
          item => item.metadata?.labels?.['app.kubernetes.io/name'] === label,
        )
        .map(item => ({
          name: item.metadata?.name ?? '',
          phase: item.status?.phase ?? 'Unknown',
          reason:
            item.status?.reason ||
            item.status?.containerStatuses?.[0]?.state?.waiting?.reason ||
            item.status?.containerStatuses?.[0]?.state?.terminated?.reason ||
            '',
          createdAt: item.metadata?.creationTimestamp ?? '',
          startedAt: item.status?.startTime ?? '',
          containers: (item.status?.containerStatuses ?? []).map(container => ({
            name: container.name ?? '',
            ready: container.ready === true,
            restarts: container.restartCount ?? 0,
            image: container.image ?? '',
            imageId: container.imageID ?? '',
          })),
        })),
    };
  }

  async evidence(
    project: PortalProject,
    input: AnalysisInput,
  ): Promise<Evidence[]> {
    const unavailable = (): Evidence[] => [
      {
        id: 'deployment',
        source: 'kubernetes',
        query: 'namespaced Deployment selected by registry app/service labels',
        timestamp: input.end,
        state: 'unavailable',
      },
      {
        id: 'workload-events',
        source: 'kubernetes',
        query: 'namespaced Events filtered to the selected Deployment and Pods',
        timestamp: input.end,
        state: 'unavailable',
      },
    ];
    try {
      this.validate(project, input.service);
      const overview = await this.overview(project, input.service);
      const eventBody = await this.get(
        `/api/v1/namespaces/${project.namespace}/events?limit=200`,
        1_048_576,
      );
      const parsed = JSON.parse(eventBody) as {
        items?: KubernetesEvent[];
        metadata?: { continue?: string };
      };
      if (!Array.isArray(parsed.items))
        throw new Error('Invalid Kubernetes event list');

      const deployment = overview.deployments[0];
      const deploymentTimestamp =
        deployment?.updatedAt || deployment?.createdAt;
      const deploymentEvidence: Evidence = {
        id: 'deployment',
        source: 'kubernetes',
        query: 'namespaced Deployment selected by registry app/service labels',
        timestamp: deploymentTimestamp || overview.observedAt,
        state: deployment ? 'available' : 'missing',
        value: deployment?.observedGeneration,
        unit: 'observed-generation',
        samples: deployment
          ? [
              redactTelemetry(
                JSON.stringify({
                  name: deployment.name,
                  image: deployment.image,
                  generation: deployment.generation,
                  observedGeneration: deployment.observedGeneration,
                  desired: deployment.desired,
                  ready: deployment.ready,
                  available: deployment.available,
                  createdAt: deployment.createdAt,
                  updatedAt: deployment.updatedAt,
                  observedAt: overview.observedAt,
                }),
                this.options.secrets,
              ),
            ]
          : [],
        truncated: overview.deployments.length > 1,
      };
      const names = new Set([
        ...(deployment ? [deployment.name] : []),
        ...overview.pods.map(pod => pod.name),
      ]);
      const start = Date.parse(input.start);
      const end = Date.parse(input.end);
      const events = parsed.items
        .map(event => ({
          event,
          timestamp:
            event.eventTime ??
            event.lastTimestamp ??
            event.firstTimestamp ??
            event.metadata?.creationTimestamp ??
            '',
        }))
        .filter(
          ({ event, timestamp }) =>
            names.has(event.involvedObject?.name ?? '') &&
            Number.isFinite(Date.parse(timestamp)) &&
            Date.parse(timestamp) >= start &&
            Date.parse(timestamp) <= end,
        )
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
      const selected = events.slice(0, 50);
      const eventEvidence: Evidence = {
        id: 'workload-events',
        source: 'kubernetes',
        query: 'namespaced Events filtered to the selected Deployment and Pods',
        timestamp: selected[0]?.timestamp ?? input.end,
        state: selected.length ? 'available' : 'missing',
        value: events.reduce((sum, item) => sum + (item.event.count ?? 1), 0),
        unit: 'events',
        samples: selected.map(({ event, timestamp }) =>
          redactTelemetry(
            JSON.stringify({
              timestamp,
              type: event.type ?? '',
              reason: event.reason ?? '',
              kind: event.involvedObject?.kind ?? '',
              name: event.involvedObject?.name ?? '',
              count: event.count ?? 1,
              message: event.message ?? '',
            }),
            this.options.secrets,
          ),
        ),
        truncated: events.length > 50 || Boolean(parsed.metadata?.continue),
      };
      return [deploymentEvidence, eventEvidence];
    } catch {
      return unavailable();
    }
  }

  async logs(project: PortalProject, service: string, podNameInput: string) {
    this.validate(project, service);
    if (!podName.test(podNameInput) || podNameInput.length > 253)
      throw new InputError('Invalid pod name');
    const pods = await this.listPods(project);
    const pod = pods.find(
      item =>
        item.metadata?.name === podNameInput &&
        item.metadata.labels?.['app.kubernetes.io/name'] ===
          `${project.appName}-${service}` &&
        item.spec?.containers?.some(container => container.name === service),
    );
    if (!pod) throw new NotAllowedError('Pod access denied');
    const path = `/api/v1/namespaces/${project.namespace}/pods/${podNameInput}/log?container=${service}&tailLines=100&timestamps=true&limitBytes=65536`;
    const raw = await this.get(path, 66_000);
    return {
      pod: podNameInput,
      lines: redactTelemetry(raw, this.options.secrets, 65536),
    };
  }
}
