import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import {
  ConflictError,
  InputError,
  NotAllowedError,
  NotFoundError,
  ServiceUnavailableError,
} from '@backstage/errors';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import express from 'express';
import Router from 'express-promise-router';
import {
  LocalOperationsModel,
  TelemetryAdapters,
  validateAnalysisInput,
} from './aiOps';
import { portalRegistryRef } from './portalRegistry';
import { KubernetesWorkloadReader } from './kubernetesWorkloads';
import { GithubActionsReader } from './githubActionsReader';
import { MonolithicStatusReader } from './monolithicStatus';
import { GithubActionsSecretsApiClient } from './scaffolderGithubSecrets';
import { RuntimeApplier, VaultRuntimeStore } from './runtimeConfig';
import { grafanaTarget } from './grafanaDashboard';
import { createRuntimeRouter } from './runtimeConfigRouter';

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
        auth: coreServices.auth,
        catalog: catalogServiceRef,
      },
      async init({
        config,
        http,
        httpAuth,
        registry,
        logger,
        scheduler,
        auth,
        catalog,
      }) {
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
        const kubernetesConfig = config.getOptionalConfig('aiOps.kubernetes');
        const workloads = kubernetesConfig
          ? new KubernetesWorkloadReader({
              url: kubernetesConfig.getString('url'),
              tokenFile: kubernetesConfig.getString('tokenFile'),
              caFile: kubernetesConfig.getString('caFile'),
              secrets,
            })
          : undefined;
        const model = new LocalOperationsModel({
          url:
            config.getOptionalString('aiOps.ollamaUrl') ??
            'http://ollama:11434',
          model: config.getOptionalString('aiOps.model') ?? 'qwen2.5:1.5b',
          secrets,
        });
        const actions = new GithubActionsReader(
          config
            .getOptionalConfigArray('integrations.github')?.[0]
            ?.getOptionalString('token') ?? '',
        );
        const monolithicStatus = new MonolithicStatusReader({
          host: process.env.MONO_SSH_HOST,
          user: process.env.MONO_SSH_USER,
          port: process.env.MONO_SSH_PORT,
          // Prefer the Backstage-only control key; fall back to the deploy key.
          privateKeyBase64:
            process.env.MONO_CONTROL_SSH_PRIVATE_KEY_B64 ||
            process.env.MONO_SSH_PRIVATE_KEY_B64,
          knownHostsBase64: process.env.MONO_SSH_KNOWN_HOSTS_B64,
        });
        const runtimeConfig = config.getOptionalConfig('runtimeConfig');
        const runtimeStore = new VaultRuntimeStore({
          url:
            runtimeConfig?.getOptionalString('vault.url') ??
            'http://vault:8200',
          roleIdFile:
            runtimeConfig?.getOptionalString('vault.roleIdFile') ??
            '/run/secrets/backstage-vault-role-id',
          secretIdFile:
            runtimeConfig?.getOptionalString('vault.secretIdFile') ??
            '/run/secrets/backstage-vault-secret-id',
        });
        const githubToken =
          config
            .getOptionalConfigArray('integrations.github')?.[0]
            ?.getOptionalString('token') ?? '';
        const runtimeApplier = new RuntimeApplier({
          github: githubToken.trim()
            ? {
                owner: config.getOptionalString('scaffolder.github.centralOwner'),
                dispatch: (owner, repository, workflow, ref) =>
                  new GithubActionsSecretsApiClient(githubToken).dispatchBootstrap(
                    owner,
                    repository,
                    workflow,
                    ref,
                  ),
              }
            : undefined,
          kubernetes: kubernetesConfig
            ? {
                url: kubernetesConfig.getString('url'),
                caFile: kubernetesConfig.getString('caFile'),
                tokenFile:
                  runtimeConfig?.getOptionalString('kubernetes.tokenFile') ??
                  '/run/secrets/backstage-k3s-restarter-token',
              }
            : undefined,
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
        router.get('/projects/:app/grafana', async (req, res) => {
          const project = await registry.authorizedProject(
            res.locals.identity,
            req.params.app,
          );
          const publicUrl =
            config.getOptionalString('grafana.publicUrl') ??
            'http://localhost:3001';
          const entity = await catalog.getEntityByRef(project.entityRef, {
            credentials: await auth.getOwnServiceCredentials(),
          });
          const target = grafanaTarget(entity?.metadata.annotations, project);
          const url = new URL(target.path, publicUrl);
          if (
            !['http:', 'https:'].includes(url.protocol) ||
            url.username ||
            url.password
          ) {
            throw new Error('Grafana public URL is invalid');
          }
          url.searchParams.set(target.variable, target.value);
          res.setHeader('Cache-Control', 'no-store');
          res.json({
            url: url.toString(),
            namespace: project.namespace,
            kind: target.kind,
          });
        });
        router.get('/projects/:app/actions/runs', async (req, res) => {
          const project = await registry.authorizedProject(
            res.locals.identity,
            req.params.app,
          );
          const page =
            req.query.page === undefined ? 1 : Number(req.query.page);
          res.setHeader('Cache-Control', 'no-store');
          res.json(await actions.runs(project, page));
        });
        router.get('/projects/:app/monolithic/status', async (req, res) => {
          await registry.authorizedProject(res.locals.identity, req.params.app);
          res.setHeader('Cache-Control', 'no-store');
          res.json(await monolithicStatus.read(req.params.app));
        });
        router.get(
          '/projects/:app/actions/runs/:runId/jobs',
          async (req, res) => {
            const project = await registry.authorizedProject(
              res.locals.identity,
              req.params.app,
            );
            res.setHeader('Cache-Control', 'no-store');
            res.json(await actions.jobs(project, Number(req.params.runId)));
          },
        );
        router.get('/projects/:app/workload', async (req, res) => {
          const project = await registry.authorizedProject(
            res.locals.identity,
            req.params.app,
          );
          if (typeof req.query.service !== 'string')
            throw new InputError('Service is required');
          if (!workloads)
            throw new Error('Kubernetes observer is not configured');
          res.setHeader('Cache-Control', 'no-store');
          res.json(await workloads.overview(project, req.query.service));
        });
        router.get('/projects/:app/pods/:pod/logs', async (req, res) => {
          const project = await registry.authorizedProject(
            res.locals.identity,
            req.params.app,
          );
          if (typeof req.query.service !== 'string')
            throw new InputError('Service is required');
          if (!workloads)
            throw new Error('Kubernetes observer is not configured');
          res.setHeader('Cache-Control', 'no-store');
          res.json(
            await workloads.logs(project, req.query.service, req.params.pod),
          );
        });
        router.use(
          createRuntimeRouter({
            registry,
            store: runtimeStore,
            applier: runtimeApplier,
            lookupAnnotations: async entityRef =>
              (
                await catalog.getEntityByRef(entityRef, {
                  credentials: await auth.getOwnServiceCredentials(),
                })
              )?.metadata.annotations,
          }),
        );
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
          const [telemetryEvidence, workloadEvidence] = await Promise.all([
            telemetry.collect(project, input),
            workloads
              ? workloads.evidence(project, input)
              : Promise.resolve([]),
          ]);
          const evidence = [...telemetryEvidence, ...workloadEvidence];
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
            if (error instanceof NotFoundError) {
              res.status(404).json({ error: error.message });
              return;
            }
            if (error instanceof ConflictError) {
              res.status(409).json({ error: error.message });
              return;
            }
            if (error instanceof ServiceUnavailableError) {
              res.status(503).json({ error: error.message });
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
