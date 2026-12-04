import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConflictError,
  InputError,
  NotFoundError,
  ServiceUnavailableError,
} from '@backstage/errors';
import {
  findTarget,
  RuntimeApplier,
  runtimeKind,
  runtimeTargets,
  validateRuntimeName,
  validateRuntimeValue,
  VaultRuntimeStore,
} from './runtimeConfig';

/** In-memory KV v2 with AppRole login, enough for the store's calls. */
function fakeVault(initial: Record<string, Record<string, string>> = {}) {
  const secrets = new Map(
    Object.entries(initial).map(([path, data]) => [path, { data, version: 1 }]),
  );
  const calls: { method: string; path: string; token?: string; body?: any }[] = [];
  let sealed = false;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/v1\//, '');
    const method = init?.method ?? 'GET';
    const token = (init?.headers as Record<string, string>)['X-Vault-Token'];
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, token, body });
    const reply = (status: number, json: unknown = {}) =>
      new Response(JSON.stringify(json), { status });
    if (sealed) return reply(503, { errors: ['Vault is sealed'] });
    if (path === 'auth/approle/login') {
      return body.role_id === 'role' && body.secret_id === 'secret'
        ? reply(200, { auth: { client_token: 'hvs.T', lease_duration: 900 } })
        : reply(400);
    }
    if (token !== 'hvs.T') return reply(403);
    const metadata = path.match(/^kv\/metadata\/(.+)$/);
    if (metadata) {
      const secret = secrets.get(metadata[1]);
      return secret
        ? reply(200, { data: { current_version: secret.version, updated_time: '2026-12-04T10:00:00Z' } })
        : reply(404);
    }
    const data = path.match(/^kv\/data\/(.+)$/);
    if (data && method === 'GET') {
      const secret = secrets.get(data[1]);
      return secret ? reply(200, { data: { data: secret.data } }) : reply(404);
    }
    if (data && method === 'POST') {
      const current = secrets.get(data[1]);
      if ((current?.version ?? 0) !== body.options.cas) {
        return reply(400, { errors: ['check-and-set parameter did not match the current version'] });
      }
      const version = (current?.version ?? 0) + 1;
      secrets.set(data[1], { data: body.data, version });
      return reply(200, { data: { version } });
    }
    return reply(404);
  };
  return {
    fetchImpl,
    calls,
    secrets,
    seal: () => {
      sealed = true;
    },
  };
}

async function credentialFiles() {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-config-'));
  await writeFile(join(dir, 'role'), 'role\n');
  await writeFile(join(dir, 'secret'), 'secret\n');
  return { roleIdFile: join(dir, 'role'), secretIdFile: join(dir, 'secret') };
}

const micro = { appName: 'orders', namespace: 'demo-orders', services: ['api', 'worker'] };
const apiTarget = { service: 'api', path: 'apps/micro/demo-orders/api' };

describe('runtime variable rules', () => {
  it('accepts valid names and values', () => {
    expect(validateRuntimeName('LOG_LEVEL')).toBe('LOG_LEVEL');
    expect(validateRuntimeValue('p=ss word#1')).toBe('p=ss word#1');
  });

  it.each(['lower', '1ABC', 'A-B', 'A'.repeat(65), undefined])('rejects name %p', name => {
    expect(() => validateRuntimeName(name)).toThrow(InputError);
  });

  it.each(['PORT', 'APP_NAME', 'APP_ENVIRONMENT', 'PLATFORM_RUNTIME_CONFIG', 'PLATFORM_X'])(
    'reserves %s',
    name => expect(() => validateRuntimeName(name)).toThrow(/reserved/),
  );

  it.each(['a\nb', 'a\rb', 'a\0b', 'x'.repeat(2049), 5])('rejects value %p', value => {
    expect(() => validateRuntimeValue(value)).toThrow(InputError);
  });
});

describe('runtime targets', () => {
  it('maps a microservice to one path per service in its own namespace', () => {
    expect(runtimeTargets(micro, 'microservice')).toEqual([
      apiTarget,
      { service: 'worker', path: 'apps/micro/demo-orders/worker' },
    ]);
  });

  it('maps a monolith to its app path', () => {
    expect(runtimeTargets({ ...micro, services: ['app'] }, 'monolithic')).toEqual([
      { service: 'app', path: 'apps/mono/orders' },
    ]);
  });

  it('refuses a namespace that does not belong to the app', () => {
    expect(() => runtimeTargets({ ...micro, namespace: 'demo-billing' }, 'microservice')).toThrow(
      InputError,
    );
  });

  it('derives kind from the catalog annotation only', () => {
    expect(runtimeKind({ 'portal.doan.dev/delivery': 'monolithic' })).toBe('monolithic');
    expect(runtimeKind({})).toBe('microservice');
    expect(runtimeKind(undefined)).toBe('microservice');
  });

  it('rejects a service outside the project', () => {
    expect(() => findTarget(runtimeTargets(micro, 'microservice'), 'billing')).toThrow(InputError);
  });
});

describe('VaultRuntimeStore', () => {
  async function store(initial?: Record<string, Record<string, string>>) {
    const vault = fakeVault(initial);
    const files = await credentialFiles();
    return {
      vault,
      store: new VaultRuntimeStore({ url: 'http://vault:8200', ...files, fetch: vault.fetchImpl }),
    };
  }

  it('lists names without values and hides the platform seed key', async () => {
    const { store: s } = await store({
      'apps/micro/demo-orders/api': { PLATFORM_RUNTIME_CONFIG: 'v1', DB_PASSWORD: 's3cr3t', A: 'x' },
    });
    const listing = await s.list(apiTarget);
    expect(listing).toEqual({
      service: 'api',
      version: 1,
      updatedAt: '2026-12-04T10:00:00Z',
      keys: ['A', 'DB_PASSWORD'],
    });
    expect(JSON.stringify(listing)).not.toContain('s3cr3t');
  });

  it('treats a missing path as empty version 0', async () => {
    const { store: s } = await store();
    expect(await s.list(apiTarget)).toEqual({ service: 'api', version: 0, updatedAt: undefined, keys: [] });
  });

  it('reveals one value and 404s for unknown keys', async () => {
    const { store: s } = await store({ 'apps/micro/demo-orders/api': { DB_PASSWORD: 's3cr3t' } });
    await expect(s.reveal(apiTarget, 'DB_PASSWORD')).resolves.toBe('s3cr3t');
    await expect(s.reveal(apiTarget, 'OTHER')).rejects.toThrow(NotFoundError);
  });

  it('sets with check-and-set and keeps other keys', async () => {
    const { store: s, vault } = await store({ 'apps/micro/demo-orders/api': { A: '1' } });
    await expect(s.set(apiTarget, 'B', '2', 1)).resolves.toBe(2);
    expect(vault.secrets.get('apps/micro/demo-orders/api')?.data).toEqual({ A: '1', B: '2' });
    const write = vault.calls.find(call => call.method === 'POST' && call.path.startsWith('kv/data'));
    expect(write?.body.options.cas).toBe(1);
  });

  it('creates a missing path with cas 0', async () => {
    const { store: s, vault } = await store();
    await expect(s.set(apiTarget, 'A', '1', 0)).resolves.toBe(1);
    expect(vault.secrets.get('apps/micro/demo-orders/api')?.data).toEqual({ A: '1' });
  });

  it('rejects a stale version with a conflict', async () => {
    const { store: s } = await store({ 'apps/micro/demo-orders/api': { A: '1' } });
    await expect(s.set(apiTarget, 'B', '2', 0)).rejects.toThrow(ConflictError);
    await expect(s.remove(apiTarget, 'A', 7)).rejects.toThrow(ConflictError);
  });

  it('removes a key by rewriting the secret without it', async () => {
    const { store: s, vault } = await store({
      'apps/micro/demo-orders/api': { PLATFORM_RUNTIME_CONFIG: 'v1', A: '1', B: '2' },
    });
    await s.remove(apiTarget, 'A', 1);
    expect(vault.secrets.get('apps/micro/demo-orders/api')?.data).toEqual({
      PLATFORM_RUNTIME_CONFIG: 'v1',
      B: '2',
    });
  });

  it('refuses reserved names and more than 64 variables', async () => {
    const data = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`K${i}`, 'v']));
    const { store: s } = await store({ 'apps/micro/demo-orders/api': data });
    await expect(s.set(apiTarget, 'PORT', '1', 1)).rejects.toThrow(/reserved/);
    await expect(s.set(apiTarget, 'K64', 'v', 1)).rejects.toThrow(/At most 64/);
  });

  it('reports a sealed Vault as unavailable', async () => {
    const { store: s, vault } = await store();
    vault.seal();
    await expect(s.list(apiTarget)).rejects.toThrow(ServiceUnavailableError);
  });

  it('is unconfigured when credential files are missing', async () => {
    const s = new VaultRuntimeStore({
      url: 'http://vault:8200',
      roleIdFile: '/nonexistent/role',
      secretIdFile: '/nonexistent/secret',
    });
    await expect(s.configured()).resolves.toBe(false);
    await expect(s.list(apiTarget)).rejects.toThrow(/not configured/);
  });

  it('logs in once and reuses the token', async () => {
    const { store: s, vault } = await store({ 'apps/micro/demo-orders/api': { A: '1' } });
    await s.list(apiTarget);
    await s.list(apiTarget);
    expect(vault.calls.filter(call => call.path === 'auth/approle/login')).toHaveLength(1);
  });
});

describe('RuntimeApplier', () => {
  it('dispatches the monolith CI workflow on main', async () => {
    const dispatch = jest.fn().mockResolvedValue(undefined);
    const applier = new RuntimeApplier({ github: { owner: 'Ch3nT0', dispatch } });
    await expect(applier.applyMonolithic('shop')).resolves.toEqual({
      kind: 'monolithic',
      workflowUrl: 'https://github.com/Ch3nT0/shop/actions/workflows/ci.yaml',
    });
    expect(dispatch).toHaveBeenCalledWith('Ch3nT0', 'shop', 'ci.yaml', 'main');
  });

  it('fails clearly without a GitHub owner', async () => {
    const applier = new RuntimeApplier({ github: { dispatch: jest.fn() } });
    await expect(applier.applyMonolithic('shop')).rejects.toThrow(ServiceUnavailableError);
  });

  it('force-syncs the ExternalSecret, waits for a newer refresh, then restarts', async () => {
    const calls: string[] = [];
    let refreshes = 0;
    const kubeRequest = async (method: string, path: string, body?: any) => {
      calls.push(`${method} ${path}${body ? ` ${JSON.stringify(body)}` : ''}`);
      if (method === 'GET') {
        refreshes += 1;
        // before-read, then one stale poll, then a fresh refresh
        const refreshTime = refreshes < 3 ? '2026-12-04T10:00:00Z' : '2026-12-04T10:00:05Z';
        return { status: { refreshTime, conditions: [{ type: 'Ready', status: 'True' }] } };
      }
      return {};
    };
    const applier = new RuntimeApplier({
      kubeRequest,
      now: () => Date.parse('2026-12-04T10:00:01Z'),
      sleep: async () => undefined,
    });
    await expect(applier.applyMicroservice(micro, ['api'])).resolves.toEqual({
      kind: 'microservice',
      restarted: ['api'],
    });
    const es = '/apis/external-secrets.io/v1/namespaces/demo-orders/externalsecrets/orders-api-runtime';
    expect(calls[0]).toBe(`GET ${es}`);
    expect(calls[1]).toContain(`PATCH ${es}`);
    expect(calls[1]).toContain('force-sync');
    expect(calls.at(-1)).toContain('PATCH /apis/apps/v1/namespaces/demo-orders/deployments/orders-api');
    expect(calls.at(-1)).toContain('kubectl.kubernetes.io/restartedAt');
    expect(calls.filter(c => c.startsWith('GET'))).toHaveLength(3);
  });

  it('does not restart when the sync fails', async () => {
    const calls: string[] = [];
    let gets = 0;
    const applier = new RuntimeApplier({
      kubeRequest: async (method, path) => {
        calls.push(`${method} ${path}`);
        if (method !== 'GET') return {};
        gets += 1;
        return gets === 1
          ? { status: { refreshTime: '2026-12-04T10:00:00Z' } }
          : {
              status: {
                refreshTime: '2026-12-04T10:00:09Z',
                conditions: [{ type: 'Ready', status: 'False' }],
              },
            };
      },
      sleep: async () => undefined,
    });
    await expect(applier.applyMicroservice(micro, ['api'])).rejects.toThrow(/could not be synced/);
    expect(calls.some(c => c.includes('/deployments/'))).toBe(false);
  });
});
