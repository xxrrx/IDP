import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import {
  ConflictError,
  InputError,
  NotFoundError,
  ServiceUnavailableError,
} from '@backstage/errors';
import type { PortalProject } from './portalRegistry';

/**
 * Runtime variables of generated apps live in Vault KV v2 (mount `kv`):
 *   Monolithic:   kv/apps/mono/<app>
 *   Microservice: kv/apps/micro/<namespace>/<service>
 * The host deploy helper and External Secrets Operator read the same paths,
 * so the rules below must match deploy/monolithic/host-helper.sh.
 */
export type RuntimeKind = 'monolithic' | 'microservice';
export type RuntimeTarget = { service: string; path: string };
export type RuntimeListing = {
  service: string;
  version: number;
  updatedAt?: string;
  keys: string[];
};

export const RUNTIME_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const RUNTIME_RESERVED_NAMES = [
  'PORT',
  'METRICS_PORT',
  'APP_VERSION',
  'APP_NAME',
  'SERVICE_NAME',
  'APP_ENVIRONMENT',
];
/** Seeded so ExternalSecrets are Ready before real variables exist. */
export const RUNTIME_SEED_KEY = 'PLATFORM_RUNTIME_CONFIG';
export const RUNTIME_MAX_VARIABLES = 64;
export const RUNTIME_MAX_VALUE_LENGTH = 2048;
const DNS_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export function validateRuntimeName(name: unknown): string {
  if (typeof name !== 'string' || !RUNTIME_NAME_PATTERN.test(name)) {
    throw new InputError(
      'Variable names must start with A-Z and contain only A-Z, 0-9 and _ (max 64)',
    );
  }
  if (RUNTIME_RESERVED_NAMES.includes(name) || name.startsWith('PLATFORM_')) {
    throw new InputError(`${name} is reserved by the platform`);
  }
  return name;
}

export function validateRuntimeValue(value: unknown): string {
  if (typeof value !== 'string') throw new InputError('Value must be a string');
  if (value.length > RUNTIME_MAX_VALUE_LENGTH) {
    throw new InputError(
      `Value is longer than ${RUNTIME_MAX_VALUE_LENGTH} characters`,
    );
  }
  if (/[\n\r\0]/.test(value)) {
    throw new InputError('Value must be a single line without NUL bytes');
  }
  return value;
}

export function runtimeKind(annotations?: Record<string, string>): RuntimeKind {
  return annotations?.['portal.doan.dev/delivery'] === 'monolithic'
    ? 'monolithic'
    : 'microservice';
}

export function runtimeTargets(
  project: Pick<PortalProject, 'appName' | 'namespace' | 'services'>,
  kind: RuntimeKind,
): RuntimeTarget[] {
  if (!DNS_NAME.test(project.appName)) throw new InputError('Invalid app name');
  if (kind === 'monolithic') {
    return [{ service: 'app', path: `apps/mono/${project.appName}` }];
  }
  if (project.namespace !== `demo-${project.appName}`) {
    throw new InputError('Project namespace does not match its app');
  }
  return project.services
    .filter(service => DNS_NAME.test(service))
    .map(service => ({
      service,
      path: `apps/micro/${project.namespace}/${service}`,
    }));
}

export function findTarget(targets: RuntimeTarget[], service: string) {
  const target = targets.find(candidate => candidate.service === service);
  if (!target) throw new InputError('Unknown service for this project');
  return target;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Current = {
  data: Record<string, string>;
  version: number;
  updatedAt?: string;
};

export class VaultRuntimeStore {
  private token?: { value: string; expiresAt: number };

  constructor(
    private readonly options: {
      url: string;
      roleIdFile: string;
      secretIdFile: string;
      fetch?: Fetch;
      now?: () => number;
      timeoutMs?: number;
    },
  ) {}

  private get fetch(): Fetch {
    return this.options.fetch ?? fetch;
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  async configured() {
    try {
      await Promise.all([
        readFile(this.options.roleIdFile),
        readFile(this.options.secretIdFile),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  private async send(method: string, path: string, body?: unknown, token?: string) {
    let response: Response;
    try {
      response = await this.fetch(new URL(`/v1/${path}`, this.options.url).toString(), {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Vault-Token': token } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch {
      throw new ServiceUnavailableError('Vault is unreachable');
    }
    const text = await response.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    return { status: response.status, json };
  }

  private async login(): Promise<string> {
    if (this.token && this.token.expiresAt > this.now() + 30_000) {
      return this.token.value;
    }
    let roleId: string;
    let secretId: string;
    try {
      [roleId, secretId] = (
        await Promise.all([
          readFile(this.options.roleIdFile, 'utf8'),
          readFile(this.options.secretIdFile, 'utf8'),
        ])
      ).map(value => value.trim());
    } catch {
      throw new ServiceUnavailableError('Runtime config is not configured');
    }
    const { status, json } = await this.send('POST', 'auth/approle/login', {
      role_id: roleId,
      secret_id: secretId,
    });
    const value = json?.auth?.client_token;
    if (status !== 200 || typeof value !== 'string') {
      throw new ServiceUnavailableError(
        status === 503 ? 'Vault is sealed' : 'Vault login failed',
      );
    }
    const ttl = Number(json.auth.lease_duration) || 300;
    this.token = { value, expiresAt: this.now() + ttl * 1000 };
    return value;
  }

  private async call(method: string, path: string, body?: unknown) {
    let result = await this.send(method, path, body, await this.login());
    if (result.status === 403) {
      // Token revoked or expired early: log in again once.
      this.token = undefined;
      result = await this.send(method, path, body, await this.login());
    }
    if (result.status === 503) throw new ServiceUnavailableError('Vault is sealed');
    return result;
  }

  private async current(path: string): Promise<Current> {
    const metadata = await this.call('GET', `kv/metadata/${path}`);
    if (metadata.status === 404) return { data: {}, version: 0 };
    if (metadata.status !== 200) throw new ServiceUnavailableError('Vault read failed');
    const version = Number(metadata.json?.data?.current_version) || 0;
    const updatedAt = metadata.json?.data?.updated_time;
    const secret = await this.call('GET', `kv/data/${path}`);
    if (secret.status === 404) return { data: {}, version, updatedAt };
    if (secret.status !== 200) throw new ServiceUnavailableError('Vault read failed');
    const raw = secret.json?.data?.data ?? {};
    const data: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') data[key] = value;
    }
    return { data, version, updatedAt };
  }

  /** Names only; values never leave this class except through reveal(). */
  async list(target: RuntimeTarget): Promise<RuntimeListing> {
    const { data, version, updatedAt } = await this.current(target.path);
    return {
      service: target.service,
      version,
      updatedAt,
      keys: Object.keys(data)
        .filter(key => key !== RUNTIME_SEED_KEY)
        .sort(),
    };
  }

  async reveal(target: RuntimeTarget, key: string) {
    validateRuntimeName(key);
    const { data } = await this.current(target.path);
    if (!(key in data)) throw new NotFoundError('Variable not found');
    return data[key];
  }

  private async write(path: string, data: Record<string, string>, version: number) {
    const result = await this.call('POST', `kv/data/${path}`, {
      options: { cas: version },
      data,
    });
    if (result.status === 400 && JSON.stringify(result.json).includes('check-and-set')) {
      throw new ConflictError('Variables changed meanwhile; reload and retry');
    }
    if (result.status !== 200 && result.status !== 204) {
      throw new ServiceUnavailableError('Vault write failed');
    }
    return Number(result.json?.data?.version) || version + 1;
  }

  async set(target: RuntimeTarget, key: string, value: string, expectedVersion: number) {
    validateRuntimeName(key);
    validateRuntimeValue(value);
    const { data, version } = await this.current(target.path);
    if (version !== expectedVersion) {
      throw new ConflictError('Variables changed meanwhile; reload and retry');
    }
    const next = { ...data, [key]: value };
    const userKeys = Object.keys(next).filter(name => name !== RUNTIME_SEED_KEY);
    if (userKeys.length > RUNTIME_MAX_VARIABLES) {
      throw new InputError(`At most ${RUNTIME_MAX_VARIABLES} variables per service`);
    }
    return this.write(target.path, next, version);
  }

  async remove(target: RuntimeTarget, key: string, expectedVersion: number) {
    validateRuntimeName(key);
    const { data, version } = await this.current(target.path);
    if (version !== expectedVersion) {
      throw new ConflictError('Variables changed meanwhile; reload and retry');
    }
    if (!(key in data)) throw new NotFoundError('Variable not found');
    const next = { ...data };
    delete next[key];
    return this.write(target.path, next, version);
  }
}

type KubeRequest = (method: string, path: string, body?: unknown) => Promise<any>;

export type ApplyResult =
  | { kind: 'monolithic'; workflowUrl: string }
  | { kind: 'microservice'; restarted: string[] };

export class RuntimeApplier {
  constructor(
    private readonly options: {
      github?: {
        owner?: string;
        dispatch: (owner: string, repository: string, workflow: string, ref: string) => Promise<void>;
      };
      kubernetes?: { url: string; tokenFile: string; caFile: string };
      kubeRequest?: KubeRequest;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
      syncTimeoutMs?: number;
    },
  ) {}

  private async kube(method: string, path: string, body?: unknown) {
    if (this.options.kubeRequest) return this.options.kubeRequest(method, path, body);
    const config = this.options.kubernetes;
    if (!config) throw new ServiceUnavailableError('Kubernetes restart access is not configured');
    let token: string;
    let ca: Buffer;
    try {
      [token, ca] = await Promise.all([
        readFile(config.tokenFile, 'utf8'),
        readFile(config.caFile),
      ]);
    } catch {
      throw new ServiceUnavailableError('Kubernetes restart access is not configured');
    }
    const url = new URL(path, config.url);
    if (url.protocol !== 'https:') throw new Error('Kubernetes API requires TLS');
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          method,
          ca,
          timeout: 10_000,
          headers: {
            Authorization: `Bearer ${token.trim()}`,
            Accept: 'application/json',
            ...(payload
              ? {
                  'Content-Type': 'application/merge-patch+json',
                  'Content-Length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if ((res.statusCode ?? 500) >= 300) {
              reject(
                res.statusCode === 404
                  ? new NotFoundError('Kubernetes object not found')
                  : new ServiceUnavailableError(`Kubernetes request failed (${res.statusCode})`),
              );
              return;
            }
            try {
              resolve(text ? JSON.parse(text) : {});
            } catch {
              resolve({});
            }
          });
        },
      );
      req.on('timeout', () => req.destroy(new ServiceUnavailableError('Kubernetes request timed out')));
      req.on('error', error =>
        reject(error instanceof ServiceUnavailableError ? error : new ServiceUnavailableError('Kubernetes is unreachable')),
      );
      if (payload) req.write(payload);
      req.end();
    });
  }

  async applyMonolithic(app: string): Promise<ApplyResult> {
    const owner = this.options.github?.owner?.trim();
    if (!this.options.github || !owner) {
      throw new ServiceUnavailableError('GitHub dispatch is not configured');
    }
    await this.options.github.dispatch(owner, app, 'ci.yaml', 'main');
    return {
      kind: 'monolithic',
      workflowUrl: `https://github.com/${owner}/${app}/actions/workflows/ci.yaml`,
    };
  }

  async applyMicroservice(
    project: Pick<PortalProject, 'appName' | 'namespace'>,
    services: string[],
  ): Promise<ApplyResult> {
    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
    const ns = encodeURIComponent(project.namespace);
    const stamp = new Date(now()).toISOString();
    const restarted: string[] = [];
    for (const service of services) {
      const workload = `${project.appName}-${service}`;
      const externalSecret = `/apis/external-secrets.io/v1/namespaces/${ns}/externalsecrets/${encodeURIComponent(`${workload}-runtime`)}`;
      const before = Date.parse(
        (await this.kube('GET', externalSecret))?.status?.refreshTime ?? '',
      );
      await this.kube('PATCH', externalSecret, {
        metadata: { annotations: { 'force-sync': stamp } },
      });
      // Wait for a refresh newer than the one before our request, so the
      // restart picks up the new values.
      const deadline = now() + (this.options.syncTimeoutMs ?? 45_000);
      for (;;) {
        const status = (await this.kube('GET', externalSecret))?.status ?? {};
        const ready = (status.conditions ?? []).find((c: any) => c.type === 'Ready');
        const refreshed = Date.parse(status.refreshTime ?? '');
        const fresh = Number.isFinite(refreshed) && (!Number.isFinite(before) || refreshed > before);
        if (fresh && ready?.status === 'True') break;
        if (fresh && ready?.status === 'False') {
          throw new ServiceUnavailableError(`Variables for ${service} could not be synced`);
        }
        if (now() > deadline) {
          throw new ServiceUnavailableError(`Timed out waiting for ${service} variables to sync`);
        }
        await sleep(2000);
      }
      await this.kube(
        'PATCH',
        `/apis/apps/v1/namespaces/${ns}/deployments/${encodeURIComponent(workload)}`,
        {
          spec: {
            template: {
              metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': stamp } },
            },
          },
        },
      );
      restarted.push(service);
    }
    return { kind: 'microservice', restarted };
  }
}
