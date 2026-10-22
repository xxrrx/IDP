import { TemplateAction } from '@backstage/plugin-scaffolder-node';
import { GithubActionsSecretsApiClient } from './scaffolderGithubSecrets';
import {
  createProvisionMonolithicDeliveryAction,
  MonolithicDeliveryClient,
} from './scaffolderMonolithicSecrets';
import { PortalRegistry } from './portalRegistry';

class MockClient implements MonolithicDeliveryClient {
  secrets: string[] = [];
  variables: string[] = [];
  enabled = false;
  dispatches = 0;
  validations = 0;
  failPhase?: string;

  async validateMonolithicTarget(
    _owner: string,
    _repo: string,
    _catalogOwner: string,
    taskId: string,
  ) {
    this.validations += 1;
    if (taskId !== 'mono-task' || this.failPhase === 'target')
      throw new Error('target mismatch');
    return 42;
  }
  async getPublicKey() {
    return { keyId: 'key-id', key: 'public-key' };
  }
  async putSecret(input: { name: string }) {
    if (this.failPhase === input.name)
      throw new Error('sensitive upstream body');
    this.secrets.push(input.name);
  }
  async listSecretNames() {
    return this.failPhase === 'missing-secret'
      ? this.secrets.filter(name => name !== 'MONO_SSH_KNOWN_HOSTS')
      : this.secrets;
  }
  async upsertVariable(_owner: string, _repo: string, name: string) {
    if (this.failPhase === name) throw new Error('sensitive upstream body');
    this.variables.push(name);
  }
  async listVariableNames() {
    return this.variables;
  }
  async enableImageCi() {
    this.enabled = true;
  }
  async dispatchBootstrap() {
    this.dispatches += 1;
    if (this.failPhase === 'dispatch')
      throw new Error('sensitive upstream body');
  }
}

async function run(
  client: MockClient,
  overrides: Record<string, unknown> = {},
) {
  const output: Record<string, unknown> = {};
  const action = createProvisionMonolithicDeliveryAction({
    centralOwner: 'central-platform',
    dockerHubUsername: 'registry-user',
    dockerHubToken: 'sensitive-docker-token',
    sshPrivateKeyBase64: Buffer.from('sensitive-private-key').toString(
      'base64',
    ),
    sshKnownHostsBase64: Buffer.from(
      'deploy.example.test ssh-ed25519 AAAAtest',
    ).toString('base64'),
    sshHost: 'deploy.example.test',
    sshUser: 'mono-deploy',
    sshPort: '22',
    client,
    dockerHubRepository: {
      ensurePublic: async (account: string, repository: string) =>
        `docker.io/${account}/${repository}`,
    },
    encrypt: async (value: string) => `encrypted:${value.length}`,
    sleep: async () => undefined,
    ...overrides,
  }) as unknown as TemplateAction;
  await action.handler({
    input: {
      repositoryName: 'orders-mono',
      catalogOwner: 'group:default/platform-team',
    },
    output(name: string, value: unknown) {
      output[name] = value;
    },
    task: { id: 'mono-task' },
    logger: { info: jest.fn() },
    user: {
      ref: 'user:default/alice',
      entity: {
        apiVersion: 'backstage.io/v1alpha1',
        kind: 'User',
        metadata: { name: 'alice' },
        spec: { memberOf: ['platform-team'] },
      },
    },
  } as never);
  return output;
}

describe('portal:github:provision-monolithic-delivery', () => {
  it('links the verified immutable repo ID to the project for CI visibility', async () => {
    const registry = {
      identity: jest.fn(async () => ({
        entityRef: 'user:default/alice',
        issuer: 'issuer',
        subject: 'alice',
        isAdmin: false,
      })),
      configureProject: jest.fn(async () => undefined),
    } as unknown as PortalRegistry;
    await run(new MockClient(), { registry });
    expect(registry.configureProject).toHaveBeenCalledWith(
      expect.objectContaining({ entityRef: 'user:default/alice' }),
      'orders-mono',
      { appRepoId: 42, environment: 'development', services: ['app'] },
    );
  });
  it('checks the published task marker and Monolithic workflow through GitHub contents', async () => {
    const files: Record<string, string> = {
      '.template-root': 'app\n',
      '.portal-provisioning-task': 'another-task\n',
      'catalog-info.yaml': 'spec:\n  owner: group:default/platform-team\n',
      '.github/workflows/ci.yaml':
        "vars.IMAGE_CI_ENABLED == 'true'\nscripts/deploy-ssh.sh\n",
    };
    const request = jest.fn(async (url: string) => {
      if (url.endsWith('/repos/central-platform/orders-mono')) {
        return new Response(
          JSON.stringify({ id: 42, full_name: 'central-platform/orders-mono' }),
          { status: 200 },
        );
      }
      const path = Object.keys(files).find(file =>
        url.includes(`/contents/${file}?`),
      );
      if (!path) return new Response(null, { status: 404 });
      return new Response(
        JSON.stringify({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(files[path]).toString('base64'),
        }),
        { status: 200 },
      );
    });
    const api = new GithubActionsSecretsApiClient('fixture-token', request);
    await expect(
      api.validateMonolithicTarget(
        'central-platform',
        'orders-mono',
        'group:default/platform-team',
        'mono-task',
      ),
    ).rejects.toThrow('task-owned Monolithic target');
    files['.portal-provisioning-task'] = 'mono-task\n';
    await expect(
      api.validateMonolithicTarget(
        'central-platform',
        'orders-mono',
        'group:default/platform-team',
        'mono-task',
      ),
    ).resolves.toBe(42);
  });

  it('confirms all fixed names before activation and is safe to retry', async () => {
    const client = new MockClient();
    const first = await run(client);
    const second = await run(client);
    expect(first).toEqual(second);
    expect(first.secretNames).toEqual([
      'DOCKERHUB_USERNAME',
      'DOCKERHUB_TOKEN',
      'MONO_SSH_PRIVATE_KEY',
      'MONO_SSH_KNOWN_HOSTS',
    ]);
    expect(first.imageRepository).toBe('docker.io/registry-user/orders-mono');
    expect(first.variableNames).toEqual([
      'MONO_SSH_HOST',
      'MONO_SSH_USER',
      'MONO_SSH_PORT',
    ]);
    expect(client.validations).toBe(2);
    expect(client.enabled).toBe(true);
    expect(client.dispatches).toBe(2);
    expect(JSON.stringify(first)).not.toContain('sensitive-');
  });

  it('rejects an unapproved target before writing credentials', async () => {
    const client = new MockClient();
    client.failPhase = 'target';
    await expect(run(client)).rejects.toThrow('phase=validate-target');
    expect(client.secrets).toHaveLength(0);
    expect(client.enabled).toBe(false);
  });

  it('keeps CI disabled when the public image repository cannot be ensured', async () => {
    const client = new MockClient();
    await expect(
      run(client, {
        dockerHubRepository: {
          ensurePublic: async () => {
            throw new Error('sensitive upstream body');
          },
        },
      }),
    ).rejects.toThrow('phase=ensure-public-image-repo');
    expect(client.secrets).toHaveLength(0);
    expect(client.enabled).toBe(false);
  });

  it('does not enable CI if a secret or variable is missing', async () => {
    for (const phase of ['missing-secret', 'MONO_SSH_PORT']) {
      const client = new MockClient();
      client.failPhase = phase;
      await expect(run(client)).rejects.toThrow(
        /phase=confirm-secrets|phase=put-variable:MONO_SSH_PORT/,
      );
      expect(client.enabled).toBe(false);
      expect(client.dispatches).toBe(0);
    }
  });

  it('reports partial dispatch failure without secret values', async () => {
    const client = new MockClient();
    client.failPhase = 'dispatch';
    await expect(run(client)).rejects.toThrow(
      /phase=dispatch.*without republishing/,
    );
    expect(client.enabled).toBe(true);
    expect(client.dispatches).toBe(1);
  });

  it('requires matching trusted host data before any API call', async () => {
    const client = new MockClient();
    await expect(
      run(client, { sshHost: 'other.example.test' }),
    ).rejects.toThrow('known-hosts entry does not match');
    expect(client.validations).toBe(0);
  });
});
