import { InputError } from '@backstage/errors';
import { TemplateAction } from '@backstage/plugin-scaffolder-node';
import { PortalRegistry } from './portalRegistry';

/** Invoked for every privileged action, including direct task submissions. */
export function guardProjectAction<T extends TemplateAction<any, any>>(
  action: T,
  registry: PortalRegistry,
  nameField: string,
): T {
  return {
    ...action,
    async handler(ctx) {
      if (!ctx.user?.ref)
        throw new InputError('Authenticated project creator is required');
      const identity = await registry.identity(ctx.user.ref);
      const project = await registry.authorizedProject(
        identity,
        String(ctx.input[nameField]),
      );
      if (
        project.taskId !== ctx.task.id ||
        project.actorEntityRef !== ctx.user.ref.toLowerCase()
      ) {
        throw new InputError(
          'Action is not owned by this project task and creator',
        );
      }
      await action.handler(ctx);
    },
  };
}
