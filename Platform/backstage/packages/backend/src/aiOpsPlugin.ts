import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { InputError, NotAllowedError } from '@backstage/errors';
import express from 'express';
import Router from 'express-promise-router';
import {
  LocalOperationsModel,
  TelemetryAdapters,
  validateAnalysisInput,
} from './aiOps';
import { portalRegistryRef } from './portalRegistry';

export default createBackendPlugin({
  pluginId: 'ai-ops',
  register(env) {
    env.registerInit({
      deps: {
        config: coreServices.rootConfig,
        http: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        registry: portalRegistryRef,
        logger: coreServices.logger,
        scheduler: coreServices.scheduler,
      },
      async init({ config, http, httpAuth, registry, logger, scheduler }) {
        await scheduler.scheduleTask({
          id: 'purge-expired-reports',
          frequency: { hours: 1 },
          timeout: { minutes: 1 },
          fn: () => registry.purgeExpired(),
        });
        const secrets = [
          'integrations.github.0.token',
          'scaffolder.gitops.token',
          'scaffolder.dockerHub.token',
          'auth.session.secret',
          'backend.database.connection.password',
        ].flatMap(key => {
          try {
            return [config.getOptionalString(key) ?? ''];
          } catch {
            return [];
          }
        });
        secrets.push(
          ...(config.getOptionalConfigArray('integrations.github') ?? []).map(
            c => c.getOptionalString('token') ?? '',
          ),
        );
        for (const environment of ['production', 'development'])
          secrets.push(
            config.getOptionalString(
              `auth.providers.oidc.${environment}.clientSecret`,
            ) ?? '',
          );
        const telemetry = new TelemetryAdapters({
          prometheusUrl:
            config.getOptionalString('aiOps.prometheusUrl') ??
            'http://prometheus:9090',
          lokiUrl: config.getOptionalString('aiOps.lokiUrl'),
          secrets,
        });
        const model = new LocalOperationsModel({
          url:
            config.getOptionalString('aiOps.ollamaUrl') ??
            'http://ollama:11434',
          model: config.getOptionalString('aiOps.model') ?? 'qwen2.5:1.5b',
          secrets,
        });
        const router = Router();
        router.use(express.json({ limit: '4kb' }));
        router.use(async (req, res, next) => {
          const credentials = await httpAuth.credentials(req, {
            allow: ['user'],
          });
          res.locals.identity = await registry.identity(
            credentials.principal.userEntityRef,
          );
          next();
        });
        router.get('/projects', async (_req, res) => {
          const projects = await registry.list(res.locals.identity);
          res.json({ projects, isAdmin: res.locals.identity.isAdmin });
        });
        router.get('/audit', async (_req, res) =>
          res.json({ events: await registry.audit(res.locals.identity) }),
        );
        const recent = new Map<string, number>();
        router.post('/projects/:app/analyze', async (req, res) => {
          const project = await registry.authorizedProject(
            res.locals.identity,
            req.params.app,
          );
          const input = validateAnalysisInput(project, req.body);
          const now = Date.now();
          const ref = res.locals.identity.entityRef;
          if (now - (recent.get(ref) ?? 0) < 60_000) {
            res.status(429).json({ error: 'Wait one minute between analyses' });
            return;
          }
          for (const [key, time] of recent)
            if (now - time > 60_000) recent.delete(key);
          if (recent.size >= 1000) {
            res
              .status(503)
              .json({ error: 'Analysis capacity reached; retry later' });
            return;
          }
          recent.set(ref, now);
          const evidence = await telemetry.collect(project, input);
          const report = await model.analyze(project, input, evidence);
          const id = await registry.saveReport(
            res.locals.identity,
            project.appName,
            report,
          );
          logger.info('AI Ops read-only analysis completed', {
            reportId: id,
            projectId: project.projectId,
            actorEntityRef: ref,
            durationMs: report.durationMs,
          });
          res.json({ id, ...report });
        });
        router.get('/reports/:id', async (req, res) => {
          if (!/^[a-f0-9-]{36}$/.test(req.params.id))
            throw new InputError('Invalid report ID');
          res.json(await registry.report(res.locals.identity, req.params.id));
        });
        router.delete('/reports/:id', async (req, res) => {
          if (!/^[a-f0-9-]{36}$/.test(req.params.id))
            throw new InputError('Invalid report ID');
          await registry.deleteReport(res.locals.identity, req.params.id);
          res.status(204).end();
        });
        router.use(
          (
            error: unknown,
            _req: express.Request,
            res: express.Response,
            _next: express.NextFunction,
          ) => {
            if (error instanceof NotAllowedError) {
              res.status(403).json({ error: error.message });
              return;
            }
            if (error instanceof InputError) {
              res.status(400).json({ error: error.message });
              return;
            }
            logger.warn(
              'AI Ops source or inference request failed; no operational data logged',
            );
            res.status(503).json({
              error:
                'Analysis unavailable: check local model and telemetry source health, then retry',
            });
          },
        );
        http.use(router);
      },
    });
  },
});
