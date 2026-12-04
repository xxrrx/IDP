import {
  parseEntityRef,
  stringifyEntityRef,
  UserEntity,
} from '@backstage/catalog-model';
import { InputError } from '@backstage/errors';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import sodium from 'libsodium-wrappers';

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
export const DOCKERHUB_SECRET_NAMES = [
  'DOCKERHUB_USERNAME',
  'DOCKERHUB_TOKEN',
] as const;
export const IMAGE_CI_VARIABLE = 'IMAGE_CI_ENABLED';
export const IMAGE_CI_WORKFLOW = 'ci.yaml';

export interface GithubActionsSecretsClient {
  getPublicKey(
    owner: string,
    repository: string,
  ): Promise<{ keyId: string; key: string }>;
  putSecret(input: {
    owner: string;
    repository: string;
    name: string;
    encryptedValue: string;
    keyId: string;
  }): Promise<void>;
  listSecretNames(owner: string, repository: string): Promise<string[]>;
  validateProvisionTarget(
    owner: string,
    repository: string,
    catalogOwner: string,
  ): Promise<void>;
  enableImageCi(owner: string, repository: string): Promise<void>;
  dispatchBootstrap(
    owner: string,
    repository: string,
    workflow: string,
    ref: string,
  ): Promise<void>;
}

type Request = (url: string, init?: RequestInit) => Promise<Response>;

export class GithubActionsSecretsApiClient
  implements GithubActionsSecretsClient
{
  constructor(
    private readonly token: string,
    private readonly request: Request = fetch,
    private readonly timeoutMs = 15_000,
  ) {
    if (!token.trim()) {
      throw new InputError('GitHub Actions secret credential is missing');
    }
  }

  private async call(path: string, init?: RequestInit): Promise<any> {
    let response: Response;
    try {
      response = await this.request(`https://api.github.com${path}`, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...init?.headers,
        },
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || error.name === 'TimeoutError')
      ) {
        throw new Error('GitHub Actions secret request timed out');
      }
      throw new Error('GitHub Actions secret request failed');
    }
    if (!response.ok) {
      let message: string;
      if (response.status === 404) {
        message = 'GitHub repository or Actions resource was not found';
      } else if (response.status === 401 || response.status === 403) {
        message = 'GitHub denied Actions secret provisioning';
      } else {
        message = `GitHub Actions secret request failed with status ${response.status}`;
      }
      const error = new Error(message) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
    // Variable creation returns 201 without a JSON body; updates return 204.
    if (response.status === 204 || response.status === 201) return undefined;
    try {
      return await response.json();
    } catch {
      throw new Error('GitHub Actions secret response is invalid');
    }
  }

  async getPublicKey(owner: string, repository: string) {
    const result = await this.call(
      `/repos/${owner}/${repository}/actions/secrets/public-key`,
    );
    return { keyId: result.key_id, key: result.key };
  }

  private async getTextFile(owner: string, repository: string, path: string) {
    const result = await this.call(
      `/repos/${owner}/${repository}/contents/${path}?ref=main`,
    );
    if (result.type !== 'file' || result.encoding !== 'base64') {
      throw new Error('Published repository validation file is invalid');
    }
    return Buffer.from(result.content, 'base64').toString('utf8');
  }

  async validateProvisionTarget(
    owner: string,
    repository: string,
    catalogOwner: string,
  ) {
    const [marker, catalog, workflow] = await Promise.all([
      this.getTextFile(owner, repository, '.template-root'),
      this.getTextFile(owner, repository, 'catalog-info.yaml'),
      this.getTextFile(owner, repository, '.github/workflows/ci.yaml'),
    ]);
    const ownerLine = catalog
      .split(/\r?\n/)
      .some(line => line.trim() === `owner: ${catalogOwner}`);
    if (
      marker.trim() !== 'app' ||
      !ownerLine ||
      !workflow.includes("vars.IMAGE_CI_ENABLED == 'true'")
    ) {
      throw new Error(
        'Repository is not the expected owner-bound gated application target',
      );
    }
  }

  async putSecret(input: {
    owner: string;
    repository: string;
    name: string;
    encryptedValue: string;
    keyId: string;
  }) {
    await this.call(
      `/repos/${input.owner}/${input.repository}/actions/secrets/${input.name}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          encrypted_value: input.encryptedValue,
          key_id: input.keyId,
        }),
      },
    );
  }

  async listSecretNames(owner: string, repository: string) {
    return this.listNames(owner, repository, 'secrets');
  }

  private async listNames(
    owner: string,
    repository: string,
    resource: 'secrets' | 'variables',
  ): Promise<string[]> {
    const names: string[] = [];
    // Bound reads even if upstream metadata changes during pagination.
    for (let page = 1; page <= 10; page += 1) {
      const result = await this.call(
        `/repos/${owner}/${repository}/actions/${resource}?per_page=100&page=${page}`,
      );
      const items = result?.[resource];
      if (
        !Array.isArray(items) ||
        items.some(item => typeof item?.name !== 'string' || !item.name)
      ) {
        throw new Error('GitHub Actions metadata response is invalid');
      }
      names.push(...items.map(item => item.name));
      if (items.length < 100) return names;
    }
    throw new Error('GitHub Actions metadata pagination limit exceeded');
  }

  async upsertVariable(
    owner: string,
    repository: string,
    name: string,
    value: string,
  ) {
    const path = `/repos/${owner}/${repository}/actions/variables`;
    const body = JSON.stringify({ name, value });
    const update = () =>
      this.call(`${path}/${name}`, { method: 'PATCH', body });
    try {
      await update();
      return;
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
    try {
      await this.call(path, { method: 'POST', body });
    } catch (error) {
      // Another retry may create the same name after PATCH returned 404.
      // One final PATCH converges the value without an unbounded retry loop.
      if (![409, 422].includes((error as { status?: number }).status ?? 0)) {
        throw error;
      }
      await update();
    }
  }

  async listVariableNames(owner: string, repository: string) {
    return this.listNames(owner, repository, 'variables');
  }

  async validateMonolithicTarget(
    owner: string,
    repository: string,
    catalogOwner: string,
    taskId: string,
  ): Promise<number> {
    const [repo, marker, taskMarker, catalog, workflow] = await Promise.all([
      this.call(`/repos/${owner}/${repository}`),
      this.getTextFile(owner, repository, '.template-root'),
      this.getTextFile(owner, repository, '.portal-provisioning-task'),
      this.getTextFile(owner, repository, 'catalog-info.yaml'),
      this.getTextFile(owner, repository, '.github/workflows/ci.yaml'),
    ]);
    if (
      !Number.isSafeInteger(repo.id) ||
      repo.id < 1 ||
      repo.full_name !== `${owner}/${repository}` ||
      marker.trim() !== 'app' ||
      taskMarker.trim() !== taskId ||
      !catalog
        .split(/\r?\n/)
        .some(line => line.trim() === `owner: ${catalogOwner}`) ||
      !workflow.includes("vars.IMAGE_CI_ENABLED == 'true'") ||
      !workflow.includes('scripts/deploy-ssh.sh')
    ) {
      throw new Error(
        'Repository is not the expected task-owned Monolithic target',
      );
    }
    return repo.id;
  }

  async enableImageCi(owner: string, repository: string) {
    await this.upsertVariable(owner, repository, IMAGE_CI_VARIABLE, 'true');
  }

  async dispatchBootstrap(
    owner: string,
    repository: string,
    workflow: string,
    ref: string,
  ) {
    await this.call(
      `/repos/${owner}/${repository}/actions/workflows/${encodeURIComponent(
        workflow,
      )}/dispatches`,
      { method: 'POST', body: JSON.stringify({ ref }) },
    );
  }
}

export async function encryptGithubSecret(value: string, publicKey: string) {
  await sodium.ready;
  const keyBytes = sodium.from_base64(
    publicKey,
    sodium.base64_variants.ORIGINAL,
  );
  const encryptedBytes = sodium.crypto_box_seal(
    sodium.from_string(value),
    keyBytes,
  );
  return sodium.to_base64(encryptedBytes, sodium.base64_variants.ORIGINAL);
}

export function requireCatalogUser(
  ctx: {
    user?: { ref?: string; entity?: UserEntity };
  },
  requestedOwner: string,
) {
  const actorRef = ctx.user?.ref?.toLowerCase();
  const actorEntity = ctx.user?.entity;
  if (!actorRef || !actorEntity || actorEntity.kind.toLowerCase() !== 'user') {
    throw new InputError(
      'A catalog-resolved user is required to provision repository secrets',
    );
  }
  if (
    stringifyEntityRef(actorEntity).toLowerCase() !== actorRef ||
    /^user:[^/]+\/guest$/.test(actorRef)
  ) {
    throw new InputError('The secret provisioning actor is not authorized');
  }
  let catalogOwner: string;
  try {
    catalogOwner = stringifyEntityRef(
      parseEntityRef(requestedOwner, {
        defaultKind: 'Group',
        defaultNamespace: 'default',
      }),
    ).toLowerCase();
  } catch {
    throw new InputError('Catalog owner must be a valid Group entity ref');
  }
  const memberships = [
    ...(actorEntity.relations ?? [])
      .filter(relation => relation.type === 'memberOf')
      .map(relation => relation.targetRef),
    ...(actorEntity.spec?.memberOf ?? []).map(String),
  ].map(member =>
    stringifyEntityRef(
      parseEntityRef(member, {
        defaultKind: 'Group',
        defaultNamespace: actorEntity.metadata.namespace ?? 'default',
      }),
    ).toLowerCase(),
  );
  if (
    !catalogOwner.startsWith('group:') ||
    !memberships.includes(catalogOwner)
  ) {
    throw new InputError(
      'The secret provisioning actor is not a member of the owner group',
    );
  }
  return { actorRef, catalogOwner };
}

export type GithubActionsSecretsOptions = {
  centralOwner?: string;
  githubToken?: string;
  dockerHubUsername?: string;
  dockerHubToken?: string;
  client?: GithubActionsSecretsClient;
  encrypt?: (value: string, publicKey: string) => Promise<string>;
  sleep?: (milliseconds: number) => Promise<void>;
  dispatchAttempts?: number;
};

export function createProvisionGithubActionsSecretsAction(
  options: GithubActionsSecretsOptions,
) {
  return createTemplateAction({
    id: 'portal:github:provision-actions-secrets',
    description:
      'Provisions fixed Docker Hub Actions secrets from backend-only configuration.',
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
        repositoryUrl: z => z.string(),
        secretNames: z => z.array(z.string()),
        provisionedSecretCount: z => z.number(),
        imageCiEnabled: z => z.boolean(),
        bootstrapWorkflow: z => z.string(),
        bootstrapRef: z => z.string(),
      },
    },
    async handler(ctx) {
      const owner = options.centralOwner?.trim();
      const repository = ctx.input.repositoryName;
      if (!owner || !OWNER_PATTERN.test(owner)) {
        throw new InputError(
          'Central GitHub publishing owner is not configured correctly',
        );
      }
      if (!REPOSITORY_PATTERN.test(repository)) {
        throw new InputError('Invalid GitHub repository name');
      }
      const username = options.dockerHubUsername?.trim();
      const dockerHubToken = options.dockerHubToken?.trim();
      if (!username || !dockerHubToken) {
        throw new InputError(
          'Backend Docker Hub Actions credentials are not configured',
        );
      }
      const { actorRef, catalogOwner } = requireCatalogUser(
        ctx,
        ctx.input.catalogOwner,
      );
      const client =
        options.client ??
        new GithubActionsSecretsApiClient(options.githubToken ?? '');
      const encrypt = options.encrypt ?? encryptGithubSecret;
      const repositoryUrl = `https://github.com/${owner}/${repository}`;
      const recoveryError = (phase: string, action: string, error: unknown) => {
        let category = 'backend-or-network';
        if (error instanceof InputError) category = 'input';
        const status = (error as { status?: number } | undefined)?.status;
        if (status) category = `HTTP ${status}`;
        return new Error(
          `Secret provisioning failed (taskId=${ctx.task.id}, phase=${phase}, repository=${repositoryUrl}). ${action}. Failure category: ${category}`,
        );
      };
      try {
        await client.validateProvisionTarget(owner, repository, catalogOwner);
      } catch (error) {
        throw recoveryError(
          'validate-target',
          'Verify the published app ownership marker and retry this step',
          error,
        );
      }
      let publicKey: { keyId: string; key: string };
      try {
        publicKey = await client.getPublicKey(owner, repository);
      } catch (error) {
        throw recoveryError(
          'get-public-key',
          'Restore GitHub Actions secret access and retry this step',
          error,
        );
      }
      const values: Record<(typeof DOCKERHUB_SECRET_NAMES)[number], string> = {
        DOCKERHUB_USERNAME: username,
        DOCKERHUB_TOKEN: dockerHubToken,
      };
      for (const name of DOCKERHUB_SECRET_NAMES) {
        try {
          await client.putSecret({
            owner,
            repository,
            name,
            encryptedValue: await encrypt(values[name], publicKey.key),
            keyId: publicKey.keyId,
          });
        } catch (error) {
          throw recoveryError(
            `put-secret:${name}`,
            'Fix GitHub secret write access and retry; confirmed secrets are safely overwritten with the same backend values',
            error,
          );
        }
      }
      let presentNames: string[];
      try {
        presentNames = await client.listSecretNames(owner, repository);
      } catch (error) {
        throw recoveryError(
          'confirm-secret-names',
          'Restore GitHub secret metadata access and retry this step',
          error,
        );
      }
      const missing = DOCKERHUB_SECRET_NAMES.filter(
        name => !presentNames.includes(name),
      );
      if (missing.length > 0) {
        throw recoveryError(
          'confirm-secret-names',
          `GitHub did not confirm provisioned secret names: ${missing.join(
            ', ',
          )}. Retry this step; image CI remains disabled until both names are confirmed`,
          new Error(
            `GitHub did not confirm secret names: ${missing.join(', ')}`,
          ),
        );
      }
      try {
        await client.enableImageCi(owner, repository);
      } catch (error) {
        throw recoveryError(
          'enable-image-ci',
          'Restore Actions variable access and retry this step; existing secrets remain reusable',
          error,
        );
      }
      const attempts = options.dispatchAttempts ?? 4;
      const sleep =
        options.sleep ??
        ((milliseconds: number) =>
          new Promise(resolve => setTimeout(resolve, milliseconds)));
      let dispatched = false;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          await client.dispatchBootstrap(
            owner,
            repository,
            IMAGE_CI_WORKFLOW,
            'main',
          );
          dispatched = true;
          break;
        } catch (error) {
          const status = (error as { status?: number }).status;
          if (attempt === attempts || ![404, 409, 422].includes(status ?? 0)) {
            throw recoveryError(
              'dispatch-initial-image-build',
              'Actions secrets and IMAGE_CI_ENABLED are configured; retry this provisioning step without republishing the repository',
              error,
            );
          }
          await sleep(500 * 2 ** (attempt - 1));
        }
      }
      if (!dispatched) {
        throw recoveryError(
          'dispatch-initial-image-build',
          'Actions secrets and IMAGE_CI_ENABLED are configured; retry this provisioning step without republishing the repository',
          new Error('dispatch attempts exhausted'),
        );
      }
      ctx.logger.info('Provisioned repository Actions secrets', {
        timestamp: new Date().toISOString(),
        taskId: ctx.task.id,
        actorEntityRef: actorRef,
        repositoryOwner: owner,
        repositoryName: repository,
        secretNames: [...DOCKERHUB_SECRET_NAMES],
        imageCiEnabled: true,
        bootstrapWorkflow: IMAGE_CI_WORKFLOW,
      });
      ctx.output('repositoryUrl', repositoryUrl);
      ctx.output('secretNames', [...DOCKERHUB_SECRET_NAMES]);
      ctx.output('provisionedSecretCount', DOCKERHUB_SECRET_NAMES.length);
      ctx.output('imageCiEnabled', true);
      ctx.output('bootstrapWorkflow', IMAGE_CI_WORKFLOW);
      ctx.output('bootstrapRef', 'main');
    },
  });
}
