import {
  parseEntityRef,
  stringifyEntityRef,
  UserEntity,
} from '@backstage/catalog-model';
import {
  coreServices,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { InputError } from '@backstage/errors';
import {
  DefaultGithubCredentialsProvider,
  ScmIntegrations,
} from '@backstage/integration';
import { createPublishGithubAction } from '@backstage/plugin-scaffolder-backend-module-github';
import {
  createTemplateAction,
  scaffolderActionsExtensionPoint,
  TemplateAction,
} from '@backstage/plugin-scaffolder-node';
import { createProvisionGithubActionsSecretsAction } from './scaffolderGithubSecrets';

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

export type CentralGithubTargetOptions = {
  centralOwner?: string;
  credentialConfigured: boolean;
};

function requireCatalogUser(ctx: {
  user?: { ref?: string; entity?: UserEntity };
}) {
  const actorRef = ctx.user?.ref?.toLowerCase();
  const actorEntity = ctx.user?.entity;
  if (!actorRef || !actorEntity || actorEntity.kind.toLowerCase() !== 'user') {
    throw new InputError('A catalog-resolved user is required to publish');
  }
  const catalogRef = stringifyEntityRef(actorEntity).toLowerCase();
  if (actorRef !== catalogRef || /^user:[^/]+\/guest$/.test(actorRef)) {
    throw new InputError('The publishing actor is not authorized');
  }
  return { actorRef, actorEntity };
}

export function guardCentralGithubPublishAction(
  stockAction: TemplateAction<any, any>,
  options: CentralGithubTargetOptions,
): TemplateAction<any, any> {
  return {
    ...stockAction,
    async handler(ctx) {
      const owner = options.centralOwner?.trim();
      if (!owner || !OWNER_PATTERN.test(owner)) {
        throw new InputError(
          'Central GitHub publishing owner is not configured correctly',
        );
      }
      if (!options.credentialConfigured) {
        throw new InputError(
          'Central GitHub publishing credential is not configured',
        );
      }
      if (ctx.input.token !== undefined) {
        throw new InputError('A caller-supplied GitHub token is not allowed');
      }
      const repoUrl = new URL(`https://${String(ctx.input.repoUrl)}`);
      const ownerValues = repoUrl.searchParams.getAll('owner');
      const repositoryValues = repoUrl.searchParams.getAll('repo');
      const queryKeys = [...repoUrl.searchParams.keys()];
      if (
        repoUrl.host !== 'github.com' ||
        repoUrl.pathname !== '/' ||
        repoUrl.username !== '' ||
        repoUrl.password !== '' ||
        repoUrl.hash !== '' ||
        ownerValues.length !== 1 ||
        ownerValues[0] !== owner ||
        repositoryValues.length !== 1 ||
        !REPOSITORY_PATTERN.test(repositoryValues[0]) ||
        queryKeys.length !== 2
      ) {
        throw new InputError(
          'GitHub publish target must use the configured central owner',
        );
      }
      const { actorRef, actorEntity } = requireCatalogUser(ctx);
      const memberships = [
        ...(actorEntity.relations ?? [])
          .filter(relation => relation.type === 'memberOf')
          .map(relation => relation.targetRef),
        ...(actorEntity.spec?.memberOf ?? []).map(String),
      ];
      const authorizedGroups = memberships
        .map(membership => {
          try {
            return stringifyEntityRef(
              parseEntityRef(membership, {
                defaultKind: 'Group',
                defaultNamespace: actorEntity.metadata.namespace ?? 'default',
              }),
            ).toLowerCase();
          } catch {
            return '';
          }
        })
        .filter(
          membership =>
            /^group:[^/]+\/.+/.test(membership) &&
            !/^group:[^/]+\/guests$/.test(membership),
        );
      if (authorizedGroups.length === 0) {
        throw new InputError('The publishing actor has no catalog owner group');
      }
      ctx.logger.info('Authorized central GitHub publish', {
        timestamp: new Date().toISOString(),
        taskId: ctx.task.id,
        actorEntityRef: actorRef,
        repositoryOwner: owner,
        repositoryName: repositoryValues[0],
      });
      await stockAction.handler(ctx);
    },
  };
}

export function createCentralGithubTargetAction(
  options: CentralGithubTargetOptions,
) {
  return createTemplateAction({
    id: 'portal:github:repo-target',
    description:
      'Builds a GitHub publish target using the server-configured central owner.',
    schema: {
      input: {
        repositoryName: z =>
          z
            .string()
            .min(1)
            .max(100)
            .regex(REPOSITORY_PATTERN, 'Invalid GitHub repository name'),
        catalogOwner: z => z.string().min(1),
      },
      output: {
        repoUrl: z => z.string(),
        repositoryOwner: z => z.string(),
        actorEntityRef: z => z.string(),
      },
    },
    async handler(ctx) {
      const owner = options.centralOwner?.trim();
      if (!owner || !OWNER_PATTERN.test(owner)) {
        throw new InputError(
          'Central GitHub publishing owner is not configured correctly',
        );
      }
      if (!options.credentialConfigured) {
        throw new InputError(
          'Central GitHub publishing credential is not configured',
        );
      }

      const { actorRef, actorEntity } = requireCatalogUser(ctx);

      let catalogOwner: string;
      try {
        catalogOwner = stringifyEntityRef(
          parseEntityRef(ctx.input.catalogOwner, {
            defaultKind: 'Group',
            defaultNamespace: 'default',
          }),
        ).toLowerCase();
      } catch {
        throw new InputError('Catalog owner must be a valid Group entity ref');
      }
      if (!catalogOwner.startsWith('group:')) {
        throw new InputError('Catalog owner must be a valid Group entity ref');
      }

      const relationMemberships = (actorEntity.relations ?? [])
        .filter(relation => relation.type === 'memberOf')
        .map(relation => relation.targetRef.toLowerCase());
      const specMemberships = (actorEntity.spec?.memberOf ?? []).map(member =>
        stringifyEntityRef(
          parseEntityRef(String(member), {
            defaultKind: 'Group',
            defaultNamespace: actorEntity.metadata.namespace ?? 'default',
          }),
        ).toLowerCase(),
      );
      if (
        ![...relationMemberships, ...specMemberships].includes(catalogOwner)
      ) {
        throw new InputError(
          'The publishing actor is not a member of the owner group',
        );
      }

      const repositoryName = ctx.input.repositoryName;
      if (!REPOSITORY_PATTERN.test(repositoryName)) {
        throw new InputError('Invalid GitHub repository name');
      }

      ctx.output(
        'repoUrl',
        `github.com?owner=${encodeURIComponent(
          owner,
        )}&repo=${encodeURIComponent(repositoryName)}`,
      );
      ctx.output('repositoryOwner', owner);
      ctx.output('actorEntityRef', actorRef);
      ctx.logger.info('Authorized central GitHub repository target', {
        timestamp: new Date().toISOString(),
        taskId: ctx.task.id,
        actorEntityRef: actorRef,
        catalogOwner,
        repositoryName,
        repositoryOwner: owner,
      });
    },
  });
}

export default createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'central-github-target',
  register(reg) {
    reg.registerInit({
      deps: {
        config: coreServices.rootConfig,
        scaffolderActions: scaffolderActionsExtensionPoint,
      },
      async init({ config, scaffolderActions }) {
        const githubIntegrations =
          config.getOptionalConfigArray('integrations.github') ?? [];
        const githubDotCom = githubIntegrations.find(
          integration =>
            (integration.getOptionalString('host') ?? 'github.com') ===
            'github.com',
        );

        const options = {
          centralOwner: config.getOptionalString(
            'scaffolder.github.centralOwner',
          ),
          credentialConfigured: Boolean(
            githubDotCom?.getOptionalString('token')?.trim(),
          ),
        };
        const integrations = ScmIntegrations.fromConfig(config);
        const githubCredentialsProvider =
          DefaultGithubCredentialsProvider.fromIntegrations(integrations);

        scaffolderActions.addActions(
          createCentralGithubTargetAction(options),
          createProvisionGithubActionsSecretsAction({
            centralOwner: options.centralOwner,
            githubToken: githubDotCom?.getOptionalString('token'),
            dockerHubUsername: config.getOptionalString(
              'scaffolder.dockerHub.account',
            ),
            dockerHubToken: config.getOptionalString(
              'scaffolder.dockerHub.token',
            ),
          }),
          guardCentralGithubPublishAction(
            createPublishGithubAction({
              integrations,
              config,
              githubCredentialsProvider,
              requireScmUserCredentials: false,
            }),
            options,
          ),
        );
      },
    });
  },
});
