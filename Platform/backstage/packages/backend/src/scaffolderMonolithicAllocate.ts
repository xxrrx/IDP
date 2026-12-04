import { InputError } from '@backstage/errors';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import { MonolithicAllocation } from './monolithicStatus';

export type MonolithicAllocator = {
  allocate(appName: string): Promise<MonolithicAllocation>;
};

/**
 * Reserves the app's loopback port/network on the Docker host before the
 * first workflow is dispatched, so no operator step is needed. The host
 * allocator chooses every value; this action only asks for the app name.
 */
export function createAllocateMonolithicHostAction(options: {
  allocator?: MonolithicAllocator;
  dockerHubAccount?: string;
}) {
  return createTemplateAction({
    id: 'portal:monolithic:allocate-host',
    description:
      'Allocates a platform-owned Docker host port and network for a Monolithic app.',
    schema: {
      input: {
        repositoryName: z =>
          z
            .string()
            .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
            .max(40),
      },
      output: {
        port: z => z.number(),
        created: z => z.boolean(),
      },
    },
    async handler(ctx) {
      const app = ctx.input.repositoryName;
      if (!options.allocator)
        throw new InputError(
          'Monolithic host allocator is not configured (MONO_CONTROL_SSH_PRIVATE_KEY_B64)',
        );
      const account = options.dockerHubAccount?.trim().toLowerCase();
      let allocation: MonolithicAllocation;
      try {
        allocation = await options.allocator.allocate(app);
      } catch (error) {
        throw new Error(
          `Monolithic host allocation failed (taskId=${
            ctx.task.id
          }, app=${app}): ${
            (error as Error).message
          }. Nothing was published to the host. Ask an operator to check ` +
            '/opt/idp/allocator.conf and the control key, then retry this task.',
        );
      }
      const expected = account ? `docker.io/${account}/${app}` : undefined;
      if (expected && allocation.imageRepository !== expected) {
        throw new InputError(
          `Existing host allocation for ${app} uses ${allocation.imageRepository}, expected ${expected}. ` +
            `An operator must review /opt/idp/apps/${app}/deploy.conf before retrying.`,
        );
      }
      ctx.logger.info(
        `${allocation.created ? 'Allocated' : 'Reused'} host port ${
          allocation.port
        } on network ${allocation.network} for ${app}`,
      );
      ctx.output('port', allocation.port);
      ctx.output('created', allocation.created);
    },
  });
}
