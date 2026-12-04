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
  failOncePhase?: string;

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
    if (this.failPhase === 'public-key')
      throw Object.assign(new Error('sensitive upstream body'), {
        status: 403,
      });
    return { keyId: 'key-id', key: 'public-key' };
  }
  async putSecret(input: { name: string }) {
    if (this.failPhase === input.name || this.failOncePhase === input.name) {
      this.failOncePhase = undefined;
      throw new Error('sensitive upstream body');
    }
    if (!this.secrets.includes(input.name)) this.secrets.push(input.name);
  }
  async listSecretNames() {
    return this.failPhase === 'missing-secret'
      ? this.secrets.filter(name => name !== 'MONO_SSH_KNOWN_HOSTS')
      : this.secrets;
  }
  async upsertVariable(_owner: string, _repo: string, name: string) {
    if (this.failPhase === name || this.failOncePhase === name) {
      this.failOncePhase = undefined;
      throw new Error('sensitive upstream body');
    }
    if (!this.variables.includes(name)) this.variables.push(name);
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

  it('recovers a partial secret write on the same task without duplicates', async () => {
    const client = new MockClient();
    client.failOncePhase = 'MONO_SSH_PRIVATE_KEY';

    const firstAttempt = run(client);
    await expect(firstAttempt).rejects.toThrow(
      /taskId=mono-task, phase=put-secret:MONO_SSH_PRIVATE_KEY.*MONO_SSH_PRIVATE_KEY may be missing.*backend-or-network/,
    );
    await expect(firstAttempt).rejects.not.toThrow('sensitive upstream body');
    expect(client.secrets).toEqual(['DOCKERHUB_USERNAME', 'DOCKERHUB_TOKEN']);
    expect(client.enabled).toBe(false);
    expect(client.dispatches).toBe(0);

    const recovered = await run(client);
    expect(recovered.secretNames).toEqual([
      'DOCKERHUB_USERNAME',
      'DOCKERHUB_TOKEN',
      'MONO_SSH_PRIVATE_KEY',
      'MONO_SSH_KNOWN_HOSTS',
    ]);
    expect(client.secrets).toEqual(recovered.secretNames);
    expect(new Set(client.secrets).size).toBe(client.secrets.length);
    expect(client.validations).toBe(2);
    expect(client.enabled).toBe(true);
    expect(client.dispatches).toBe(1);
  });

  it('rejects an unapproved target before writing credentials', async () => {
    const client = new MockClient();
    client.failPhase = 'target';
    await expect(run(client)).rejects.toThrow('phase=validate-target');
    expect(client.secrets).toHaveLength(0);
    expect(client.enabled).toBe(false);
  });

  it('reports the repository and all incomplete work after an early API denial', async () => {
    const client = new MockClient();
    client.failPhase = 'public-key';
    const execution = run(client);
    await expect(execution).rejects.toThrow(
      /taskId=mono-task, phase=get-public-key, repository=https:\/\/github.com\/central-platform\/orders-mono.*Incomplete work: confirmation of all four Actions secret names, three SSH variables, CI activation and workflow dispatch.*retry this step.*HTTP 403/,
    );
    await expect(execution).rejects.not.toThrow('sensitive upstream body');
    expect(client.secrets).toHaveLength(0);
    expect(client.enabled).toBe(false);
    expect(client.dispatches).toBe(0);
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
      /phase=dispatch.*Incomplete work: initial workflow dispatch; repository, secret names, variable names and CI activation were already confirmed.*without republishing/,
    );
    expect(client.enabled).toBe(true);
    expect(client.dispatches).toBe(1);
  });

  it('bounds indexing retries and allows same-task recovery after exhaustion', async () => {
    const client = new MockClient();
    const dispatch = jest.spyOn(client, 'dispatchBootstrap');
    const unavailable = Object.assign(new Error('sensitive upstream body'), {
      status: 422,
    });
    dispatch.mockRejectedValue(unavailable);
    const sleep = jest.fn(async () => undefined);
    const firstAttempt = run(client, { sleep });
    await expect(firstAttempt).rejects.toThrow(
      /phase=dispatch.*without republishing.*HTTP 422/,
    );
    await expect(firstAttempt).rejects.not.toThrow('sensitive upstream body');
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls).toEqual([[500], [1000], [2000]]);
    expect(client.enabled).toBe(true);

    dispatch.mockResolvedValue(undefined);
    await expect(run(client, { sleep })).resolves.toHaveProperty(
      'imageCiEnabled',
      true,
    );
    expect(dispatch).toHaveBeenCalledTimes(5);
    expect(client.validations).toBe(2);
    expect(client.secrets).toHaveLength(4);
    expect(client.variables).toHaveLength(3);
  });

  it('requires matching trusted host data before any API call', async () => {
    const client = new MockClient();
    await expect(
      run(client, { sshHost: 'other.example.test' }),
    ).rejects.toThrow('known-hosts entry does not match');
    expect(client.validations).toBe(0);
  });

  it.each([
    {
      port: '22',
      entry:
        '# trusted host keys\nother.example.test ssh-ed25519 AAAAother\n  deploy.example.test\tssh-ed25519\tAAAAtarget\n',
    },
    {
      port: '2222',
      entry:
        '# trusted host keys\r\nother.example.test ssh-rsa AAAAother\r\n[deploy.example.test]:2222,deploy-alias ecdsa-sha2-nistp256 AAAAtarget\r\n',
    },
  ])(
    'accepts a matching trusted record in a multiline file (port $port)',
    async ({ port, entry }) => {
      const client = new MockClient();
      await expect(
        run(client, {
          sshPort: port,
          sshKnownHostsBase64: Buffer.from(entry).toString('base64'),
        }),
      ).resolves.toHaveProperty('imageCiEnabled', true);
      expect(client.validations).toBe(1);
    },
  );

  it.each([
    'deploy.example.test.attacker.test ssh-ed25519 AAAAtest',
    '[deploy.example.test]:2222 ssh-ed25519 AAAAtest',
    '# deploy.example.test ssh-ed25519 AAAAtest',
    'deploy.example.test ssh-ed25519',
    'deploy.example.test invalid-key-type AAAAtest',
  ])(
    'rejects an unusable or different trusted host record before API access',
    async entry => {
      const client = new MockClient();
      await expect(
        run(client, {
          sshKnownHostsBase64: Buffer.from(entry).toString('base64'),
        }),
      ).rejects.toThrow('known-hosts entry does not match');
      expect(client.validations).toBe(0);
      expect(client.secrets).toHaveLength(0);
      expect(client.dispatches).toBe(0);
    },
  );
});
