import { ScmIntegrations } from '@backstage/integration';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { InputError } from '@backstage/errors';
import { createFetchTemplateAction } from '@backstage/plugin-scaffolder-backend';
import {
  createTemplateAction,
  TemplateAction,
} from '@backstage/plugin-scaffolder-node';

import {
  isPublicService,
  MicroserviceInput,
  normalizePublicBaseUrl,
  SERVICE_RUNTIMES,
  validateMicroserviceInput,
} from './scaffolderMicroserviceInput';
import { PortalRegistry } from './portalRegistry';

type Render = (options: {
  ctx: any;
  url: string;
  targetPath: string;
  values: Record<string, unknown>;
}) => Promise<void>;

export function createRenderMicroserviceAppAction(options: {
  render: Render;
  githubOwner?: string;
  sharedGitopsRepo?: string;
  dockerHubAccount?: string;
  gitopsUpdaterUrl?: string;
  argocdPublicUrl?: string;
  /** Portal origin; public services are linked at /apps/<app>/<service>/. */
  publicBaseUrl?: string;
  registry?: PortalRegistry;
}): TemplateAction<MicroserviceInput> {
  return createTemplateAction({
    id: 'portal:microservice:render-app',
    description:
      'Renders one app repository containing all validated services.',
    schema: {
      input: {
        appName: z => z.string().min(2).max(40),
        description: z => z.string().min(10).max(200),
        owner: z => z.string().min(1),
        system: z => z.string().min(1),
        environment: z => z.enum(['development', 'staging', 'production']),
        services: z =>
          z
            .array(
              z.object({
                name: z.string().min(2).max(40),
                description: z.string().min(3).max(200),
                runtime: z.enum(SERVICE_RUNTIMES),
                exposure: z.enum(['auto', 'public', 'internal']).optional(),
              }),
            )
            .min(1),
      },
    },
    async handler(ctx) {
      const input = validateMicroserviceInput(ctx.input);
      if (options.registry) {
        const identity = await options.registry.identity(ctx.user?.ref ?? '');
        const project = await options.registry.authorizedProject(
          identity,
          input.appName,
        );
        if (
          project.taskId !== ctx.task.id ||
          project.catalogOwner !== input.owner.toLowerCase()
        ) {
          throw new InputError(
            'Rendered app does not match the reserved project task',
          );
        }
        await options.registry.configureProject(identity, input.appName, {
          environment: input.environment,
          services: input.services.map(service => service.name),
        });
      }
      if (
        !options.githubOwner ||
        !options.sharedGitopsRepo ||
        !options.dockerHubAccount ||
        !/^[a-z0-9](?:[a-z0-9_-]{0,38}[a-z0-9])?$/.test(
          options.dockerHubAccount,
        )
      ) {
        throw new Error('Central repository settings are not configured');
      }
      const publicBaseUrl = normalizePublicBaseUrl(options.publicBaseUrl);
      const appRoot = path.resolve(ctx.workspacePath, 'app');
      try {
        await lstat(appRoot);
        throw new InputError('Application render target already exists');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const common = {
        appName: input.appName,
        appRepo: input.appName,
        description: input.description,
        owner: input.owner,
        system: input.system,
        environment: input.environment,
        namespace: `demo-${input.appName}`,
        githubOwner: options.githubOwner,
        sharedGitopsRepo: options.sharedGitopsRepo,
        dockerHubAccount: options.dockerHubAccount,
        gitopsUpdaterUrl:
          options.gitopsUpdaterUrl ??
          'https://backstage.example.test/api/gitops-updater/v1/images',
        argocdPublicUrl:
          options.argocdPublicUrl ?? 'https://argocd.example.test',
        services: input.services,
        publicServiceUrls: publicBaseUrl
          ? input.services.filter(isPublicService).map(service => ({
              name: service.name,
              url: `${publicBaseUrl}/apps/${input.appName}/${service.name}/`,
            }))
          : [],
      };
      await options.render({
        ctx,
        url: './skeleton/app',
        targetPath: './app',
        values: common,
      });
      for (const service of input.services) {
        await options.render({
          ctx,
          url: `./skeleton/${service.runtime}`,
          targetPath: `./app/services/${service.name}`,
          values: { ...common, ...service, serviceName: service.name },
        });
      }
    },
  });
}

export function createWorkspaceRender(
  integrations: ScmIntegrations,
  reader: any,
): Render {
  const fetchTemplate = createFetchTemplateAction({ integrations, reader });
  return async ({ ctx, url, targetPath, values }) => {
    await fetchTemplate.handler({
      ...ctx,
      input: { url, targetPath, values },
      output: () => undefined,
    });
  };
}
