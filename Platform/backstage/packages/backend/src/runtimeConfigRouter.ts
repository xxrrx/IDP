import { InputError, NotFoundError } from '@backstage/errors';
import Router from 'express-promise-router';
import type { PortalIdentity, PortalProject } from './portalRegistry';
import {
  findTarget,
  RuntimeApplier,
  RuntimeListing,
  runtimeKind,
  runtimeTargets,
  validateRuntimeName,
  VaultRuntimeStore,
} from './runtimeConfig';

type Registry = {
  authorizedProject(identity: PortalIdentity, app: string): Promise<PortalProject>;
  recordAudit(
    identity: PortalIdentity,
    event: string,
    data: Record<string, string | number>,
  ): Promise<void>;
};
type Store = Pick<VaultRuntimeStore, 'configured' | 'list' | 'reveal' | 'set' | 'remove'>;
type Applier = Pick<RuntimeApplier, 'applyMonolithic' | 'applyMicroservice'>;

/**
 * Runtime config routes. Expects res.locals.identity from the ai-ops
 * authentication middleware. Ownership comes from the portal registry and the
 * app kind from the catalog entity, never from the request.
 */
export function createRuntimeRouter(options: {
  registry: Registry;
  store: Store;
  applier: Applier;
  lookupAnnotations: (entityRef: string) => Promise<Record<string, string> | undefined | null>;
}) {
  const { registry, store, applier } = options;
  const router = Router();

  const load = async (identity: PortalIdentity, app: string) => {
    const project = await registry.authorizedProject(identity, app);
    const annotations = await options.lookupAnnotations(project.entityRef);
    if (annotations === undefined || annotations === null) {
      throw new NotFoundError('Catalog entity not found');
    }
    const kind = runtimeKind(annotations);
    return { project, kind, targets: runtimeTargets(project, kind) };
  };
  const version = (value: unknown) => {
    const parsed = Number(value);
    if (value === undefined || value === '' || !Number.isSafeInteger(parsed) || parsed < 0) {
      throw new InputError('Version is required');
    }
    return parsed;
  };

  router.get('/projects/:app/runtime', async (req, res) => {
    const { kind, targets } = await load(res.locals.identity, req.params.app);
    res.setHeader('Cache-Control', 'no-store');
    if (!(await store.configured())) {
      res.json({ kind, configured: false, services: [] });
      return;
    }
    const services: RuntimeListing[] = [];
    for (const target of targets) services.push(await store.list(target));
    res.json({ kind, configured: true, services });
  });

  router.post('/projects/:app/runtime/:service/reveal', async (req, res) => {
    const { project, targets } = await load(res.locals.identity, req.params.app);
    const target = findTarget(targets, req.params.service);
    const key = validateRuntimeName(req.body?.key);
    const value = await store.reveal(target, key);
    await registry.recordAudit(res.locals.identity, 'runtime.reveal', {
      app: project.appName,
      service: target.service,
      key,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ value });
  });

  router.put('/projects/:app/runtime/:service/vars/:key', async (req, res) => {
    const { project, targets } = await load(res.locals.identity, req.params.app);
    const target = findTarget(targets, req.params.service);
    const key = validateRuntimeName(req.params.key);
    const next = await store.set(target, key, req.body?.value, version(req.body?.version));
    await registry.recordAudit(res.locals.identity, 'runtime.set', {
      app: project.appName,
      service: target.service,
      key,
    });
    res.json({ version: next });
  });

  router.delete('/projects/:app/runtime/:service/vars/:key', async (req, res) => {
    const { project, targets } = await load(res.locals.identity, req.params.app);
    const target = findTarget(targets, req.params.service);
    const key = validateRuntimeName(req.params.key);
    const next = await store.remove(target, key, version(req.query.version));
    await registry.recordAudit(res.locals.identity, 'runtime.delete', {
      app: project.appName,
      service: target.service,
      key,
    });
    res.json({ version: next });
  });

  router.post('/projects/:app/runtime/apply', async (req, res) => {
    const { project, kind, targets } = await load(res.locals.identity, req.params.app);
    const requested = req.body?.service;
    let result;
    if (kind === 'monolithic') {
      result = await applier.applyMonolithic(project.appName);
    } else {
      const services =
        typeof requested === 'string'
          ? [findTarget(targets, requested).service]
          : targets.map(target => target.service);
      result = await applier.applyMicroservice(project, services);
    }
    await registry.recordAudit(res.locals.identity, 'runtime.apply', {
      app: project.appName,
      service: typeof requested === 'string' ? requested : '*',
    });
    res.json(result);
  });

  return router;
}
