import { InputError } from '@backstage/errors';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import {
  encryptGithubSecret,
  GithubActionsSecretsApiClient,
  requireCatalogUser,
} from './scaffolderGithubSecrets';
import { PortalRegistry } from './portalRegistry';
import { DockerHubPublicRepoClient } from './dockerHubPublicRepo';

const SECRET_NAMES = [
  'DOCKERHUB_USERNAME',
  'DOCKERHUB_TOKEN',
  'MONO_SSH_PRIVATE_KEY',
  'MONO_SSH_KNOWN_HOSTS',
] as const;
const VARIABLE_NAMES = [
  'MONO_SSH_HOST',
  'MONO_SSH_USER',
  'MONO_SSH_PORT',
] as const;

export interface MonolithicDeliveryClient {
  validateMonolithicTarget(
    owner: string,
    repository: string,
    catalogOwner: string,
    taskId: string,
  ): Promise<number>;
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
  upsertVariable(
    owner: string,
    repository: string,
    name: string,
    value: string,
  ): Promise<void>;
  listVariableNames(owner: string, repository: string): Promise<string[]>;
  enableImageCi(owner: string, repository: string): Promise<void>;
  dispatchBootstrap(
    owner: string,
    repository: string,
    workflow: string,
    ref: string,
  ): Promise<void>;
}

export type MonolithicDeliveryOptions = {
  centralOwner?: string;
  githubToken?: string;
  dockerHubUsername?: string;
  dockerHubToken?: string;
  sshPrivateKeyBase64?: string;
  sshKnownHostsBase64?: string;
  sshHost?: string;
  sshUser?: string;
  sshPort?: string;
  client?: MonolithicDeliveryClient;
  encrypt?: (value: string, publicKey: string) => Promise<string>;
  sleep?: (milliseconds: number) => Promise<void>;
  registry?: PortalRegistry;
  dockerHubRepository?: Pick<DockerHubPublicRepoClient, 'ensurePublic'>;
};

function decodeSecret(value: string | undefined, name: string) {
  const encoded = value?.trim() ?? '';
  if (
    !encoded ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      encoded,
    )
  ) {
    throw new InputError(`Backend ${name} is missing or invalid`);
  }
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  if (!decoded.trim())
    throw new InputError(`Backend ${name} is missing or invalid`);
  return decoded;
}

export function createProvisionMonolithicDeliveryAction(
  options: MonolithicDeliveryOptions,
) {
  return createTemplateAction({
    id: 'portal:github:provision-monolithic-delivery',
    description:
      'Provisions fixed Docker Hub and pinned SSH Actions credentials, then activates Monolithic CI.',
    schema: {
      input: {
        repositoryName: z => z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
        catalogOwner: z => z.string().min(1),
      },
      output: {
        repositoryUrl: z => z.string(),
        imageRepository: z => z.string(),
        secretNames: z => z.array(z.string()),
        variableNames: z => z.array(z.string()),
        imageCiEnabled: z => z.boolean(),
        bootstrapWorkflow: z => z.string(),
      },
    },
    async handler(ctx) {
      const owner = options.centralOwner?.trim() ?? '';
      const repository = ctx.input.repositoryName;
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) {
        throw new InputError(
          'Central GitHub publishing owner is not configured correctly',
        );
      }
      const { actorRef, catalogOwner } = requireCatalogUser(
        ctx,
        ctx.input.catalogOwner,
      );
      const username = options.dockerHubUsername?.trim() ?? '';
      const dockerToken = options.dockerHubToken?.trim() ?? '';
      const host = options.sshHost?.trim() ?? '';
      const user = options.sshUser?.trim() ?? '';
      const port = options.sshPort?.trim() ?? '';
      if (!username || !dockerToken)
        throw new InputError('Backend Docker Hub credentials are missing');
      if (
        !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host) ||
        !/^[a-z_][a-z0-9_-]*$/.test(user) ||
        !/^[0-9]+$/.test(port) ||
        Number(port) < 1 ||
        Number(port) > 65535
      ) {
        throw new InputError(
          'Backend Monolithic SSH target is missing or invalid',
        );
      }
      const sshPrivateKey = decodeSecret(
        options.sshPrivateKeyBase64,
        'Monolithic SSH private key',
      );
      const sshKnownHosts = decodeSecret(
        options.sshKnownHostsBase64,
        'Monolithic SSH known-hosts entry',
      );
      const expectedHost = port === '22' ? host : `[${host}]:${port}`;
      if (
        !sshKnownHosts.split(/\r?\n/).some(line => {
          const [hosts, keyType, key] = line.trim().split(/\s+/);
          return (
            hosts?.split(',').includes(expectedHost) &&
            /^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521))$/.test(
              keyType ?? '',
            ) &&
            Boolean(key)
          );
        })
      ) {
        throw new InputError(
          'Backend Monolithic SSH known-hosts entry does not match the target',
        );
      }
      const client =
        options.client ??
        new GithubActionsSecretsApiClient(options.githubToken ?? '');
      const encrypt = options.encrypt ?? encryptGithubSecret;
      const repositoryUrl = `https://github.com/${owner}/${repository}`;
      const incompleteWork = (phase: string) => {
        if (phase === 'validate-target') {
          return 'repository validation, project link, public image repository, Actions secrets, SSH variables, CI activation and workflow dispatch';
        }
        if (phase === 'link-project') {
          return 'project link, public image repository, Actions secrets, SSH variables, CI activation and workflow dispatch';
        }
        if (phase === 'ensure-public-image-repo') {
          return 'public image repository, Actions secrets, SSH variables, CI activation and workflow dispatch';
        }
        if (
          phase === 'get-public-key' ||
          phase.startsWith('put-secret:') ||
          phase === 'confirm-secrets'
        ) {
          return 'confirmation of all four Actions secret names, three SSH variables, CI activation and workflow dispatch';
        }
        if (
          phase.startsWith('put-variable:') ||
          phase === 'confirm-variables'
        ) {
          return 'confirmation of all three SSH variable names, CI activation and workflow dispatch';
        }
        if (phase === 'enable-image-ci') {
          return 'CI activation and workflow dispatch';
        }
        return 'initial workflow dispatch; repository, secret names, variable names and CI activation were already confirmed';
      };
      const fail = (phase: string, instruction: string, error: unknown) => {
        const status = (error as { status?: number } | undefined)?.status;
        return new Error(
          `Monolithic delivery provisioning failed (taskId=${
            ctx.task.id
          }, phase=${phase}, repository=${repositoryUrl}). Incomplete work: ${incompleteWork(
            phase,
          )}. ${instruction}. Failure category: ${
            status ? `HTTP ${status}` : 'backend-or-network'
          }`,
        );
      };
      let appRepoId: number;
      try {
        appRepoId = await client.validateMonolithicTarget(
          owner,
          repository,
          catalogOwner,
          ctx.task.id,
        );
      } catch (error) {
        throw fail(
          'validate-target',
          'Verify the task-owned Monolithic repository before retrying this step',
          error,
        );
      }
      if (options.registry) {
        try {
          await options.registry.configureProject(
            await options.registry.identity(actorRef),
            repository,
            { appRepoId, environment: 'development', services: ['app'] },
          );
        } catch (error) {
          throw fail(
            'link-project',
            'Verify the project registry and retry this task without republishing',
            error,
          );
        }
      }
      let imageRepository: string;
      try {
        imageRepository = await (
          options.dockerHubRepository ?? new DockerHubPublicRepoClient()
        ).ensurePublic(username, repository, dockerToken);
      } catch (error) {
        throw fail(
          'ensure-public-image-repo',
          'Create or restore the public Docker Hub repository before retrying this task',
          error,
        );
      }
      let publicKey: { keyId: string; key: string };
      try {
        publicKey = await client.getPublicKey(owner, repository);
      } catch (error) {
        throw fail(
          'get-public-key',
          'Restore GitHub Actions secret access and retry this step',
          error,
        );
      }
      const secrets = {
        DOCKERHUB_USERNAME: username,
        DOCKERHUB_TOKEN: dockerToken,
        MONO_SSH_PRIVATE_KEY: sshPrivateKey,
        MONO_SSH_KNOWN_HOSTS: sshKnownHosts,
      };
      for (const name of SECRET_NAMES) {
        try {
          await client.putSecret({
            owner,
            repository,
            name,
            encryptedValue: await encrypt(secrets[name], publicKey.key),
            keyId: publicKey.keyId,
          });
        } catch (error) {
          throw fail(
            `put-secret:${name}`,
            `Retry provisioning the fixed secret names; ${name} may be missing`,
            error,
          );
        }
      }
      let confirmedSecrets: string[];
      try {
        confirmedSecrets = await client.listSecretNames(owner, repository);
      } catch (error) {
        throw fail(
          'confirm-secrets',
          'Restore GitHub secret metadata access and retry this step',
          error,
        );
      }
      const missingSecrets = SECRET_NAMES.filter(
        name => !confirmedSecrets.includes(name),
      );
      if (missingSecrets.length) {
        throw fail(
          'confirm-secrets',
          `Missing secret names: ${missingSecrets.join(
            ', ',
          )}; CI was not activated by this attempt`,
          undefined,
        );
      }
      const variables = {
        MONO_SSH_HOST: host,
        MONO_SSH_USER: user,
        MONO_SSH_PORT: port,
      };
      for (const name of VARIABLE_NAMES) {
        try {
          await client.upsertVariable(owner, repository, name, variables[name]);
        } catch (error) {
          throw fail(
            `put-variable:${name}`,
            `Retry provisioning variable ${name}; CI was not activated by this attempt`,
            error,
          );
        }
      }
      let confirmedVariables: string[];
      try {
        confirmedVariables = await client.listVariableNames(owner, repository);
      } catch (error) {
        throw fail(
          'confirm-variables',
          'Restore GitHub variable metadata access and retry this step',
          error,
        );
      }
      const missingVariables = VARIABLE_NAMES.filter(
        name => !confirmedVariables.includes(name),
      );
      if (missingVariables.length) {
        throw fail(
          'confirm-variables',
          `Missing variable names: ${missingVariables.join(
            ', ',
          )}; CI was not activated by this attempt`,
          undefined,
        );
      }
      try {
        await client.enableImageCi(owner, repository);
      } catch (error) {
        throw fail(
          'enable-image-ci',
          'Retry activation on the same repository',
          error,
        );
      }
      let dispatched = false;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await client.dispatchBootstrap(owner, repository, 'ci.yaml', 'main');
          dispatched = true;
          break;
        } catch (error) {
          const status = (error as { status?: number } | undefined)?.status;
          if (attempt === 3 || ![404, 409, 422].includes(status ?? 0)) {
            throw fail(
              'dispatch',
              'CI is enabled; retry this step without republishing the repository',
              error,
            );
          }
          await (
            options.sleep ??
            (ms => new Promise(resolve => setTimeout(resolve, ms)))
          )(500 * 2 ** attempt);
        }
      }
      if (!dispatched)
        throw fail(
          'dispatch',
          'Retry this step without republishing the repository',
          undefined,
        );
      ctx.output('repositoryUrl', repositoryUrl);
      ctx.output('imageRepository', imageRepository);
      ctx.output('secretNames', [...SECRET_NAMES]);
      ctx.output('variableNames', [...VARIABLE_NAMES]);
      ctx.output('imageCiEnabled', true);
      ctx.output('bootstrapWorkflow', 'ci.yaml');
    },
  });
}
