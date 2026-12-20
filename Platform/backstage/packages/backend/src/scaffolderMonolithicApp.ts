import { InputError } from '@backstage/errors';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import { cp, lstat, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { PortalRegistry } from './portalRegistry';
import { normalizePublicBaseUrl } from './scaffolderMicroserviceInput';

type Runtime = 'nodejs' | 'python' | 'java';
const OWNER_REF = /^group:[a-z0-9._-]+\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const SYSTEM_REF = /^system:[a-z0-9._-]+\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

function matchesEntityRef(value: string, pattern: RegExp) {
  return pattern.test(value) && !/[\r\n]/.test(value);
}

type Render = (options: {
  ctx: any;
  url: string;
  targetPath: string;
  values: Record<string, unknown>;
}) => Promise<void>;

export function createRenderMonolithicAppAction(options: {
  render: Render;
  githubOwner?: string;
  /** Portal origin; Caddy serves each app at /mono/<app>/. */
  publicBaseUrl?: string;
  registry?: PortalRegistry;
}) {
  return createTemplateAction({
    id: 'portal:monolithic:render-app',
    description: 'Renders one Monolithic repository for the selected runtime.',
    schema: {
      input: {
        appName: z =>
          z
            .string()
            .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
            .max(40),
        description: z => z.string().min(10).max(200),
        owner: z => z.string().regex(OWNER_REF),
        system: z => z.string().regex(SYSTEM_REF),
        runtime: z => z.enum(['nodejs', 'python', 'java']),
      },
    },
    async handler(ctx) {
      if (!['nodejs', 'python', 'java'].includes(ctx.input.runtime)) {
        throw new InputError('Unsupported Monolithic runtime');
      }
      if (
        !matchesEntityRef(ctx.input.owner, OWNER_REF) ||
        !matchesEntityRef(ctx.input.system, SYSTEM_REF)
      ) {
        throw new InputError(
          'Monolithic owner and system must be fully qualified catalog entity refs',
        );
      }
      const owner = options.githubOwner?.trim();
      if (!owner)
        throw new InputError('Central GitHub owner is not configured');
      if (options.registry) {
        const identity = await options.registry.identity(ctx.user?.ref ?? '');
        const project = await options.registry.authorizedProject(
          identity,
          ctx.input.appName,
        );
        if (
          project.taskId !== ctx.task.id ||
          project.catalogOwner !== ctx.input.owner.toLowerCase()
        ) {
          throw new InputError(
            'Monolithic render does not match reserved project task',
          );
        }
      }
      const publicBase = normalizePublicBaseUrl(options.publicBaseUrl);
      const publicUrl = publicBase
        ? `${publicBase}/mono/${ctx.input.appName}/`
        : undefined;
      const app = path.resolve(ctx.workspacePath, 'app');
      try {
        await lstat(app);
        throw new InputError('Monolithic render target already exists');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const values = {
        appName: ctx.input.appName,
        description: ctx.input.description,
        owner: ctx.input.owner,
        system: ctx.input.system,
        runtime: ctx.input.runtime as Runtime,
        githubOwner: owner,
        publicUrl: publicUrl ?? '',
      };
      const stage = await mkdtemp(
        path.join(ctx.workspacePath, '.mono-render-'),
      );
      const commonRoot = path.join(stage, 'common');
      const runtimeRoot = path.join(stage, 'runtime');
      const stageName = path.basename(stage);
      try {
        await options.render({
          ctx,
          url: './skeleton/app',
          targetPath: `./${stageName}/common`,
          values,
        });
        await options.render({
          ctx,
          url: `./skeleton/${ctx.input.runtime}`,
          targetPath: `./${stageName}/runtime`,
          values,
        });
        for (const entry of await readdir(runtimeRoot)) {
          await cp(
            path.join(runtimeRoot, entry),
            path.join(commonRoot, entry),
            {
              recursive: true,
              force: false,
              errorOnExist: true,
            },
          );
        }
        await rename(commonRoot, app);
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
      ctx.output('runtime', ctx.input.runtime);
      ctx.output('publicUrl', publicUrl ?? 'Public base URL not configured');
    },
  });
}
