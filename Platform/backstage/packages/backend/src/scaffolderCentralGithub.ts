import {
  parseEntityRef,
  stringifyEntityRef,
  UserEntity,
} from '@backstage/catalog-model';
import {
  coreServices,
  createBackendModule,
  LoggerService,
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
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createProvisionGithubActionsSecretsAction } from './scaffolderGithubSecrets';
import { createProvisionMonolithicDeliveryAction } from './scaffolderMonolithicSecrets';
import { PortalRegistry, portalRegistryRef } from './portalRegistry';
import { guardProjectAction } from './portalProjectGuard';
import { createAllocateMonolithicHostAction } from './scaffolderMonolithicAllocate';
import { MonolithicHostAllocator } from './monolithicStatus';

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

function redactedPublishLogger(
  logger: LoggerService,
  token: string,
): LoggerService {
  const clean = (value: unknown, depth = 0): any => {
    if (typeof value === 'string')
      return value
        .split(token)
        .join('[REDACTED]')
        .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@')
        .replace(/Bearer\s+[^\s,"'}]+/gi, 'Bearer [REDACTED]');
    if (value instanceof Error) return { message: clean(value.message) };
    if (!value || typeof value !== 'object') return value;
    if (depth > 3) return '[truncated]';
    if (Array.isArray(value))
      return value.slice(0, 20).map(v => clean(v, depth + 1));
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, clean(v, depth + 1)]),
    );
  };
  return {
    info: (message, metadata) => logger.info(clean(message), clean(metadata)),
    warn: (message, metadata) => logger.warn(clean(message), clean(metadata)),
    error: (message, metadata) => logger.error(clean(message), clean(metadata)),
    debug: (message, metadata) => logger.debug(clean(message), clean(metadata)),
    child: metadata =>
      redactedPublishLogger(logger.child(clean(metadata)), token),
  };
}

export type CentralGithubTargetOptions = {
  centralOwner?: string;
  credentialConfigured: boolean;
  githubToken?: string;
  existingRepositoryClient?: ExistingAppRepositoryClient;
  registry?: PortalRegistry;
  credentialCheck?: () => Promise<void>;
};

/** Never propagate remote response bodies, URLs containing credentials, or raw git errors. */
export async function checkCentralGithubCredential(
  token: string,
  request: typeof fetch = fetch,
) {
  let response: Response;
  try {
    response = await request('https://api.github.com/user', {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new InputError(
      'Central GitHub credential validation failed: network or timeout; contact the platform administrator',
    );
  }
  if (!response.ok) {
    let category = `HTTP ${response.status}`;
    if (response.status === 401)
      category = 'missing, invalid or expired credential';
    if (response.status === 403)
      category = 'permission denied or API rate limit';
    throw new InputError(
      `Central GitHub credential validation failed: ${category}; contact the platform administrator`,
    );
  }
}

export interface ExistingAppRepositoryClient {
  inspect(
    owner: string,
    repository: string,
  ): Promise<
    | {
        htmlUrl: string;
        defaultBranch: string;
        commitSha: string;
        templateRoot: string;
        provisioningTask: string;
        catalogInfo: string;
      }
    | undefined
  >;
}

class GithubExistingAppRepositoryClient implements ExistingAppRepositoryClient {
  constructor(private readonly token: string) {}

  private async get(path: string): Promise<any | undefined> {
    let response: Response;
    try {
      response = await fetch(`https://api.github.com${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new InputError('Existing application repository check failed');
    }
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new InputError(
        `Existing application repository check failed with status ${response.status}`,
      );
    }
    return response.json();
  }

  async inspect(owner: string, repository: string) {
    const metadata = await this.get(`/repos/${owner}/${repository}`);
    if (!metadata) return undefined;
    const branch = String(metadata.default_branch || 'main');
    const [commit, marker, provisioningTask, catalog] = await Promise.all([
      this.get(`/repos/${owner}/${repository}/commits/${branch}`),
      this.get(
        `/repos/${owner}/${repository}/contents/.template-root?ref=${branch}`,
      ),
      this.get(
        `/repos/${owner}/${repository}/contents/.portal-provisioning-task?ref=${branch}`,
      ),
      this.get(
        `/repos/${owner}/${repository}/contents/catalog-info.yaml?ref=${branch}`,
      ),
    ]);
    if (!commit || !marker || !provisioningTask || !catalog) {
      throw new InputError(
        'Existing application repository is missing ownership evidence',
      );
    }
    const decode = (file: any) =>
      file.type === 'file' && file.encoding === 'base64'
        ? Buffer.from(file.content, 'base64').toString('utf8')
        : '';
    return {
      htmlUrl: String(metadata.html_url),
      defaultBranch: branch,
      commitSha: String(commit.sha),
      templateRoot: decode(marker),
      provisioningTask: decode(provisioningTask),
      catalogInfo: decode(catalog),
    };
  }
}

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
      if (ctx.input.sourcePath !== './app' && ctx.input.sourcePath !== 'app') {
        throw new InputError(
          'Application publish sourcePath must be the rendered app root',
        );
      }
      const existingClient =
        options.existingRepositoryClient ??
        (options.githubToken
          ? new GithubExistingAppRepositoryClient(options.githubToken)
          : undefined);
      if (options.credentialCheck) await options.credentialCheck();
      if (options.registry) {
        const identity = await options.registry.identity(actorRef);
        const project = await options.registry.authorizedProject(
          identity,
          repositoryValues[0],
        );
        if (project.taskId !== ctx.task.id)
          throw new InputError(
            'Project does not belong to this scaffolder task',
          );
      }
      const repositoryUrl = `https://github.com/${owner}/${repositoryValues[0]}`;
      let existing: Awaited<ReturnType<ExistingAppRepositoryClient['inspect']>>;
      try {
        existing = await existingClient?.inspect(owner, repositoryValues[0]);
      } catch {
        throw new InputError(
          `Application publication failed (taskId=${ctx.task.id}, phase=inspect-existing, repository=${repositoryUrl}). Repository state: unknown; this target URL does not confirm that the repository exists. Incomplete work: publish or same-task reuse confirmation, secret provisioning and catalog registration. Inspect the central repository and its task marker before retrying this task; no repository was overwritten`,
        );
      }
      if (existing) {
        const existingOwner = existing.catalogInfo
          .split(/\r?\n/)
          .map(line => line.trim().toLowerCase())
          .find(line => line.startsWith('owner: '))
          ?.slice('owner: '.length);
        if (
          existing.templateRoot.trim() !== 'app' ||
          existing.provisioningTask.trim() !== ctx.task.id ||
          !existingOwner ||
          !authorizedGroups.includes(existingOwner)
        ) {
          throw new InputError(
            `Application repository collision (taskId=${ctx.task.id}, phase=inspect-existing, repository=${repositoryUrl}). Repository state: existing foreign or unverifiable content. Incomplete work: publish ownership confirmation, secret provisioning and catalog registration. Existing content is not owned by this app request; choose another name or resolve ownership without overwriting this repository`,
          );
        }
        ctx.output('remoteUrl', existing.htmlUrl);
        ctx.output(
          'repoContentsUrl',
          `${existing.htmlUrl}/blob/${existing.defaultBranch}`,
        );
        ctx.output('commitHash', existing.commitSha);
        ctx.logger.info('Reused owned application repository', {
          timestamp: new Date().toISOString(),
          taskId: ctx.task.id,
          actorEntityRef: actorRef,
          repositoryUrl: existing.htmlUrl,
          commitSha: existing.commitSha,
          recoveryAction: 'continue-with-secret-provisioning',
        });
        return;
      }
      if (existingClient) {
        const provisioningMarker = resolve(
          ctx.workspacePath,
          'app',
          '.portal-provisioning-task',
        );
        try {
          await writeFile(provisioningMarker, `${ctx.task.id}\n`, {
            flag: 'wx',
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (
            (await readFile(provisioningMarker, 'utf8')).trim() !== ctx.task.id
          ) {
            throw new InputError(
              'Rendered app contains a provisioning marker for another task',
            );
          }
        }
      }
      try {
        await stockAction.handler(
          options.githubToken
            ? {
                ...ctx,
                logger: redactedPublishLogger(ctx.logger, options.githubToken),
              }
            : ctx,
        );
      } catch {
        throw new InputError(
          `Central GitHub publication failed (taskId=${ctx.task.id}, phase=publish, repository=${repositoryUrl}). Repository state: unknown; this target URL does not confirm creation and the repository may have been created before the response failed. Incomplete work: publish confirmation, secret provisioning and catalog registration. Inspect its task marker, then retry the same task. Check backend credential permissions for repository creation, workflow files and branch rules`,
        );
      }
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

      if (options.credentialCheck) await options.credentialCheck();
      if (options.registry) {
        const identity = await options.registry.identity(actorRef);
        const project = await options.registry.reserve(identity, {
          appName: repositoryName,
          catalogOwner,
          taskId: ctx.task.id,
        });
        ctx.logger.info('Reserved audited project identity', {
          projectId: project.projectId,
          actorEntityRef: actorRef,
          taskId: ctx.task.id,
          timestamp: project.createdAt,
        });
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
        registry: portalRegistryRef,
        scaffolderActions: scaffolderActionsExtensionPoint,
      },
      async init({ config, scaffolderActions, registry }) {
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
          githubToken: githubDotCom?.getOptionalString('token'),
          registry,
          credentialCheck: () =>
            checkCentralGithubCredential(
              githubDotCom?.getOptionalString('token') ?? '',
            ),
        };
        const integrations = ScmIntegrations.fromConfig(config);
        const githubCredentialsProvider =
          DefaultGithubCredentialsProvider.fromIntegrations(integrations);

        scaffolderActions.addActions(
          createCentralGithubTargetAction(options),
          guardProjectAction(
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
            registry,
            'repositoryName',
          ),
          guardProjectAction(
            createAllocateMonolithicHostAction({
              allocator: process.env.MONO_CONTROL_SSH_PRIVATE_KEY_B64
                ? new MonolithicHostAllocator({
                    host: process.env.MONO_SSH_HOST,
                    user: process.env.MONO_SSH_USER,
                    port: process.env.MONO_SSH_PORT,
                    privateKeyBase64:
                      process.env.MONO_CONTROL_SSH_PRIVATE_KEY_B64,
                    knownHostsBase64: process.env.MONO_SSH_KNOWN_HOSTS_B64,
                  })
                : undefined,
              dockerHubAccount: config.getOptionalString(
                'scaffolder.dockerHub.account',
              ),
            }),
            registry,
            'repositoryName',
          ),
          guardProjectAction(
            createProvisionMonolithicDeliveryAction({
              centralOwner: options.centralOwner,
              githubToken: githubDotCom?.getOptionalString('token'),
              dockerHubUsername: config.getOptionalString(
                'scaffolder.dockerHub.account',
              ),
              dockerHubToken: config.getOptionalString(
                'scaffolder.dockerHub.token',
              ),
              sshPrivateKeyBase64: process.env.MONO_SSH_PRIVATE_KEY_B64,
              sshKnownHostsBase64: process.env.MONO_SSH_KNOWN_HOSTS_B64,
              sshHost: process.env.MONO_SSH_HOST,
              sshUser: process.env.MONO_SSH_USER,
              sshPort: process.env.MONO_SSH_PORT,
              registry,
            }),
            registry,
            'repositoryName',
          ),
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
