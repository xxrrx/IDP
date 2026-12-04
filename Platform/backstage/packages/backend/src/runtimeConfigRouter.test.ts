import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import express from 'express';
import {
  ConflictError,
  InputError,
  NotAllowedError,
  NotFoundError,
} from '@backstage/errors';
import type { PortalIdentity, PortalProject } from './portalRegistry';
import { createRuntimeRouter } from './runtimeConfigRouter';

const owner: PortalIdentity = { entityRef: 'user:default/a', issuer: 'i', subject: 'a', isAdmin: false };
const stranger: PortalIdentity = { entityRef: 'user:default/b', issuer: 'i', subject: 'b', isAdmin: false };

const project = (appName: string, services: string[]): PortalProject => ({
  projectId: appName,
  appName,
  createdBySub: 'a',
  issuer: 'i',
  actorEntityRef: owner.entityRef,
  catalogOwner: 'group:default/team',
  taskId: appName,
  entityRef: `component:default/${appName}`,
  gitopsPath: `apps/${appName}`,
  namespace: `demo-${appName}`,
  environment: 'development',
  services,
  createdAt: '2026-12-04T00:00:00Z',
  state: 'ready',
});
const projects: Record<string, PortalProject> = {
  orders: project('orders', ['api', 'worker']),
  shop: project('shop', ['app']),
};
const annotations: Record<string, Record<string, string>> = {
  'component:default/orders': {},
  'component:default/shop': { 'portal.doan.dev/delivery': 'monolithic' },
};

describe('runtime config routes', () => {
  let server: Server;
  let base: string;
  let identity: PortalIdentity;
  const audit: { event: string; data: Record<string, unknown> }[] = [];
  const store = {
    configured: jest.fn(async () => true),
    list: jest.fn(async (target: { service: string }) => ({
      service: target.service,
      version: 3,
      keys: ['DB_PASSWORD'],
    })),
    reveal: jest.fn(async () => 's3cr3t'),
    set: jest.fn(async () => 4),
    remove: jest.fn(async () => 5),
  };
  const applier = {
    applyMonolithic: jest.fn(async (app: string) => ({ kind: 'monolithic' as const, workflowUrl: `u/${app}` })),
    applyMicroservice: jest.fn(async (_p: unknown, services: string[]) => ({
      kind: 'microservice' as const,
      restarted: services,
    })),
  };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
      res.locals.identity = identity;
      next();
    });
    app.use(
      createRuntimeRouter({
        registry: {
          authorizedProject: async (who, name) => {
            const found = projects[name];
            if (!found || (!who.isAdmin && who.subject !== found.createdBySub)) {
              throw new NotAllowedError('Project access denied');
            }
            return found;
          },
          recordAudit: async (_who, event, data) => {
            audit.push({ event, data });
          },
        },
        store,
        applier,
        lookupAnnotations: async ref => annotations[ref],
      }),
    );
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const status =
        error instanceof NotAllowedError ? 403
        : error instanceof InputError ? 400
        : error instanceof NotFoundError ? 404
        : error instanceof ConflictError ? 409
        : 503;
      res.status(status).json({ error: (error as Error).message });
    });
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));
  beforeEach(() => {
    identity = owner;
    audit.length = 0;
    jest.clearAllMocks();
  });

  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it('lists every microservice service path for the owner', async () => {
    const response = await call('GET', '/projects/orders/runtime');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body.kind).toBe('microservice');
    expect(body.services.map((s: { service: string }) => s.service)).toEqual(['api', 'worker']);
    expect(store.list).toHaveBeenCalledWith({ service: 'api', path: 'apps/micro/demo-orders/api' });
  });

  it('uses the catalog annotation, not the request, for the monolith path', async () => {
    await call('GET', '/projects/shop/runtime?kind=microservice');
    expect(store.list).toHaveBeenCalledWith({ service: 'app', path: 'apps/mono/shop' });
  });

  it.each([
    ['GET', '/projects/orders/runtime', undefined],
    ['POST', '/projects/orders/runtime/api/reveal', { key: 'DB_PASSWORD' }],
    ['PUT', '/projects/orders/runtime/api/vars/LOG_LEVEL', { value: 'x', version: 3 }],
    ['DELETE', '/projects/orders/runtime/api/vars/LOG_LEVEL?version=3', undefined],
    ['POST', '/projects/orders/runtime/apply', {}],
  ])('denies %s %s to a non-owner without touching Vault', async (method, path, body) => {
    identity = stranger;
    const response = await call(method, path, body);
    expect(response.status).toBe(403);
    for (const fn of [store.list, store.reveal, store.set, store.remove, applier.applyMicroservice]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(audit).toEqual([]);
  });

  it('lets an admin manage any project', async () => {
    identity = { ...stranger, isAdmin: true };
    expect((await call('GET', '/projects/orders/runtime')).status).toBe(200);
  });

  it('rejects a service outside the project', async () => {
    const response = await call('PUT', '/projects/orders/runtime/billing/vars/A', { value: 'x', version: 1 });
    expect(response.status).toBe(400);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('rejects a reserved name before Vault', async () => {
    const response = await call('PUT', '/projects/orders/runtime/api/vars/PORT', { value: '1', version: 1 });
    expect(response.status).toBe(400);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('requires a version for writes and deletes', async () => {
    expect((await call('PUT', '/projects/orders/runtime/api/vars/A', { value: 'x' })).status).toBe(400);
    expect((await call('DELETE', '/projects/orders/runtime/api/vars/A')).status).toBe(400);
  });

  it('reveals with no-store and audits the key but not the value', async () => {
    const response = await call('POST', '/projects/orders/runtime/api/reveal', { key: 'DB_PASSWORD' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ value: 's3cr3t' });
    expect(audit).toEqual([
      { event: 'runtime.reveal', data: { app: 'orders', service: 'api', key: 'DB_PASSWORD' } },
    ]);
    expect(JSON.stringify(audit)).not.toContain('s3cr3t');
  });

  it('sets and deletes with the client version and audits without values', async () => {
    await call('PUT', '/projects/orders/runtime/worker/vars/TOKEN', { value: 'hush', version: 3 });
    expect(store.set).toHaveBeenCalledWith(
      { service: 'worker', path: 'apps/micro/demo-orders/worker' },
      'TOKEN',
      'hush',
      3,
    );
    await call('DELETE', '/projects/orders/runtime/worker/vars/TOKEN?version=4');
    expect(store.remove).toHaveBeenCalledWith(expect.anything(), 'TOKEN', 4);
    expect(audit.map(a => a.event)).toEqual(['runtime.set', 'runtime.delete']);
    expect(JSON.stringify(audit)).not.toContain('hush');
  });

  it('applies a monolith through CI and a microservice through restarts', async () => {
    expect(await (await call('POST', '/projects/shop/runtime/apply', {})).json()).toEqual({
      kind: 'monolithic',
      workflowUrl: 'u/shop',
    });
    expect(await (await call('POST', '/projects/orders/runtime/apply', { service: 'api' })).json()).toEqual({
      kind: 'microservice',
      restarted: ['api'],
    });
    expect(await (await call('POST', '/projects/orders/runtime/apply', {})).json()).toEqual({
      kind: 'microservice',
      restarted: ['api', 'worker'],
    });
    expect(applier.applyMicroservice).toHaveBeenCalledTimes(2);
  });

  it('reports an unconfigured store instead of failing', async () => {
    store.configured.mockResolvedValueOnce(false);
    expect(await (await call('GET', '/projects/orders/runtime')).json()).toEqual({
      kind: 'microservice',
      configured: false,
      services: [],
    });
  });
});
