import { TemplateAction } from '@backstage/plugin-scaffolder-node';

import {
  createProvisionGithubActionsSecretsAction,
  GithubActionsSecretsApiClient,
  GithubActionsSecretsClient,
} from './scaffolderGithubSecrets';

class MockSecretsClient implements GithubActionsSecretsClient {
  readonly writes: Array<{
    owner: string;
    repository: string;
    name: string;
    encryptedValue: string;
    keyId: string;
  }> = [];
  names: string[] = [];
  getPublicKeyError?: Error;
  imageCiEnabled = false;
  dispatches: Array<{ workflow: string; ref: string }> = [];
  dispatchErrors: Array<Error & { status?: number }> = [];

  async getPublicKey() {
    if (this.getPublicKeyError) throw this.getPublicKeyError;
    return { keyId: 'key-id', key: 'public-key' };
  }

  async validateProvisionTarget() {}

  async putSecret(input: (typeof this.writes)[number]) {
    this.writes.push(input);
    this.names.push(input.name);
  }

  async listSecretNames() {
    return this.names;
  }

  async enableImageCi() {
    this.imageCiEnabled = true;
  }

  async dispatchBootstrap(
    _owner: string,
    _repository: string,
    workflow: string,
    ref: string,
  ) {
    const error = this.dispatchErrors.shift();
    if (error) throw error;
    this.dispatches.push({ workflow, ref });
  }
}

async function run(options?: {
  client?: MockSecretsClient;
  repositoryName?: string;
  username?: string;
  token?: string;
  user?: unknown;
  logger?: { info: jest.Mock };
}) {
  const client = options?.client ?? new MockSecretsClient();
  const output: Record<string, unknown> = {};
  const logger = options?.logger ?? { info: jest.fn() };
  const action = createProvisionGithubActionsSecretsAction({
    centralOwner: 'central-platform',
    githubToken: 'github-backend-token',
    dockerHubUsername: options?.username ?? 'registry-account',
    dockerHubToken: options?.token ?? 'docker-secret-token',
    client,
    encrypt: async (value, key) => `sealed:${key}:${value.length}`,
    sleep: async () => undefined,
  }) as unknown as TemplateAction;
  await action.handler({
    input: {
      repositoryName: options?.repositoryName ?? 'orders',
      catalogOwner: 'group:default/platform-team',
    },
    output(name: string, value: unknown) {
      output[name] = value;
    },
    task: { id: 'task-s02' },
    logger,
    user:
      options && 'user' in options
        ? options.user
        : {
            ref: 'user:default/alice',
            entity: {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'alice' },
              spec: { memberOf: ['platform-team'] },
            },
          },
  } as never);
  return { client, output, logger };
}

describe('portal:github:provision-actions-secrets', () => {
  it('provisions and verifies only the fixed backend-sourced secret names', async () => {
    const { client, output } = await run();

    expect(client.writes).toEqual([
      {
        owner: 'central-platform',
        repository: 'orders',
        name: 'DOCKERHUB_USERNAME',
        encryptedValue: 'sealed:public-key:16',
        keyId: 'key-id',
      },
      {
        owner: 'central-platform',
        repository: 'orders',
        name: 'DOCKERHUB_TOKEN',
        encryptedValue: 'sealed:public-key:19',
        keyId: 'key-id',
      },
    ]);
    expect(output).toEqual({
      repositoryUrl: 'https://github.com/central-platform/orders',
      secretNames: ['DOCKERHUB_USERNAME', 'DOCKERHUB_TOKEN'],
      provisionedSecretCount: 2,
      imageCiEnabled: true,
      bootstrapWorkflow: 'ci.yaml',
      bootstrapRef: 'main',
    });
    expect(client.imageCiEnabled).toBe(true);
    expect(client.dispatches).toEqual([{ workflow: 'ci.yaml', ref: 'main' }]);
  });

  it('does not put credential values in logs or outputs', async () => {
    const username = 'sensitive-user';
    const token = 'sensitive-token-value';
    const { output, logger } = await run({ username, token });
    const observable = JSON.stringify({
      output,
      calls: logger.info.mock.calls,
    });

    expect(observable).not.toContain(username);
    expect(observable).not.toContain(token);
  });

  it.each([
    ['username', { username: ' ' }],
    ['token', { token: ' ' }],
  ])('fails closed when the backend %s is absent', async (_name, missing) => {
    await expect(run(missing)).rejects.toThrow(
      'Backend Docker Hub Actions credentials are not configured',
    );
  });

  it('rejects repository target injection before making a request', async () => {
    const client = new MockSecretsClient();
    await expect(
      run({ client, repositoryName: 'orders/../../other' }),
    ).rejects.toThrow('Invalid GitHub repository name');
    expect(client.writes).toHaveLength(0);
  });

  it('requires a catalog-resolved actor for direct action execution', async () => {
    await expect(run({ user: undefined })).rejects.toThrow(
      'A catalog-resolved user is required',
    );
  });

  it('rejects an actor outside the repository owner group', async () => {
    await expect(
      run({
        user: {
          ref: 'user:default/alice',
          entity: {
            apiVersion: 'backstage.io/v1alpha1',
            kind: 'User',
            metadata: { name: 'alice' },
            spec: { memberOf: ['other-team'] },
          },
        },
      }),
    ).rejects.toThrow('not a member of the owner group');
  });

  it('fails if GitHub does not confirm both secret names', async () => {
    const client = new MockSecretsClient();
    client.listSecretNames = async () => ['DOCKERHUB_USERNAME'];
    await expect(run({ client })).rejects.toThrow(
      'GitHub did not confirm provisioned secret names: DOCKERHUB_TOKEN',
    );
  });

  it('does not enable or dispatch CI when secret confirmation fails', async () => {
    const client = new MockSecretsClient();
    client.listSecretNames = async () => [];
    await expect(run({ client })).rejects.toThrow('did not confirm');
    expect(client.imageCiEnabled).toBe(false);
    expect(client.dispatches).toHaveLength(0);
  });

  it('reports a denied secret API request without writing secrets or enabling CI', async () => {
    const client = new MockSecretsClient();
    client.getPublicKeyError = Object.assign(
      new Error('remote response with sensitive credential'),
      { status: 401 },
    );

    let message = '';
    try {
      await run({ client });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('phase=get-public-key');
    expect(message).toContain('Failure category: HTTP 401');
    expect(message).not.toContain('sensitive credential');
    expect(client.writes).toHaveLength(0);
    expect(client.imageCiEnabled).toBe(false);
    expect(client.dispatches).toHaveLength(0);
  });

  it('retries workflow indexing errors after enabling CI', async () => {
    const client = new MockSecretsClient();
    const indexing = Object.assign(new Error('not indexed'), { status: 404 });
    client.dispatchErrors.push(indexing);
    await expect(run({ client })).resolves.toBeDefined();
    expect(client.dispatches).toEqual([{ workflow: 'ci.yaml', ref: 'main' }]);
  });

  it('reports partial success without republishing after dispatch exhaustion', async () => {
    const client = new MockSecretsClient();
    for (let index = 0; index < 4; index += 1) {
      client.dispatchErrors.push(
        Object.assign(new Error('not indexed'), { status: 404 }),
      );
    }
    await expect(run({ client })).rejects.toThrow(
      'retry this provisioning step without republishing the repository',
    );
    expect(client.imageCiEnabled).toBe(true);
  });

  it('recovers from dispatch partial failure by safely rerunning provisioning', async () => {
    const client = new MockSecretsClient();
    for (let index = 0; index < 4; index += 1) {
      client.dispatchErrors.push(
        Object.assign(new Error('remote body must stay hidden'), {
          status: 404,
        }),
      );
    }

    await expect(run({ client })).rejects.toThrow(
      /taskId=task-s02, phase=dispatch-initial-image-build/,
    );
    await expect(run({ client })).resolves.toBeDefined();

    expect(client.imageCiEnabled).toBe(true);
    expect(client.names).toEqual([
      'DOCKERHUB_USERNAME',
      'DOCKERHUB_TOKEN',
      'DOCKERHUB_USERNAME',
      'DOCKERHUB_TOKEN',
    ]);
    expect(client.dispatches).toEqual([{ workflow: 'ci.yaml', ref: 'main' }]);
  });
});

describe('GithubActionsSecretsApiClient failure mapping', () => {
  it('redacts malformed successful response bodies', async () => {
    const client = new GithubActionsSecretsApiClient(
      'fixture-token',
      jest.fn().mockResolvedValue(new Response('sensitive upstream body')),
    );
    await expect(client.getPublicKey('owner', 'repo')).rejects.toThrow(
      'GitHub Actions secret response is invalid',
    );
  });

  it.each(['secrets', 'variables'] as const)(
    'confirms %s names beyond the first metadata page',
    async resource => {
      const first = Array.from({ length: 100 }, (_, index) => ({
        name: `OTHER_${index}`,
      }));
      const request = jest.fn(async (url: string) =>
        Response.json({
          [resource]: url.endsWith('page=1')
            ? first
            : [{ name: 'REQUIRED_NAME' }],
        }),
      );
      const client = new GithubActionsSecretsApiClient(
        'fixture-token',
        request,
      );
      const names =
        resource === 'secrets'
          ? await client.listSecretNames('owner', 'repo')
          : await client.listVariableNames('owner', 'repo');
      expect(names).toHaveLength(101);
      expect(names).toContain('REQUIRED_NAME');
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1][0]).toContain('per_page=100&page=2');
    },
  );

  it('fails closed on invalid metadata and bounds pagination', async () => {
    const request = jest.fn(async () => Response.json({ variables: null }));
    const client = new GithubActionsSecretsApiClient('fixture-token', request);
    await expect(client.listVariableNames('owner', 'repo')).rejects.toThrow(
      'metadata response is invalid',
    );
    request.mockImplementation(async () =>
      Response.json({
        variables: Array.from({ length: 100 }, () => ({ name: 'OTHER' })),
      }),
    );
    request.mockClear();
    await expect(client.listVariableNames('owner', 'repo')).rejects.toThrow(
      'pagination limit exceeded',
    );
    expect(request).toHaveBeenCalledTimes(10);
  });

  it('updates existing CI gates directly without a truncated list lookup', async () => {
    const request = jest.fn(async () => new Response(null, { status: 204 }));
    const client = new GithubActionsSecretsApiClient('fixture-token', request);
    await client.enableImageCi('owner', 'repo');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/repo/actions/variables/IMAGE_CI_ENABLED',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ name: 'IMAGE_CI_ENABLED', value: 'true' }),
      }),
    );
  });

  it('accepts empty HTTP 201 when creating a missing variable', async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const client = new GithubActionsSecretsApiClient('fixture-token', request);
    await client.upsertVariable('owner', 'repo', 'MONO_SSH_PORT', '22');
    expect(request.mock.calls.map(([, init]) => init.method)).toEqual([
      'PATCH',
      'POST',
    ]);
  });

  it.each([409, 422])(
    'recovers a concurrent variable creation returning HTTP %s',
    async status => {
      const request = jest
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response('sensitive body', { status }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const client = new GithubActionsSecretsApiClient(
        'fixture-token',
        request,
      );
      await client.enableImageCi('owner', 'repo');
      expect(request.mock.calls.map(([, init]) => init.method)).toEqual([
        'PATCH',
        'POST',
        'PATCH',
      ]);
    },
  );

  it('propagates permission denial without attempting variable creation', async () => {
    const request = jest.fn(async () => new Response(null, { status: 403 }));
    const client = new GithubActionsSecretsApiClient('fixture-token', request);
    await expect(client.enableImageCi('owner', 'repo')).rejects.toThrow(
      'GitHub denied Actions secret provisioning',
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    [404, 'GitHub repository or Actions resource was not found'],
    [401, 'GitHub denied Actions secret provisioning'],
    [403, 'GitHub denied Actions secret provisioning'],
    [500, 'GitHub Actions secret request failed with status 500'],
  ])(
    'maps HTTP %s without including a response body',
    async (status, message) => {
      const request = jest
        .fn()
        .mockResolvedValue(
          new Response('sensitive remote response', { status }),
        );
      const client = new GithubActionsSecretsApiClient('github-token', request);
      await expect(client.getPublicKey('owner', 'repo')).rejects.toThrow(
        message,
      );
      await expect(client.getPublicKey('owner', 'repo')).rejects.not.toThrow(
        'sensitive remote response',
      );
    },
  );

  it('maps a timeout to a stable redacted error', async () => {
    const timeout = new Error('request included sensitive values');
    timeout.name = 'TimeoutError';
    const client = new GithubActionsSecretsApiClient(
      'github-token',
      jest.fn().mockRejectedValue(timeout),
    );
    await expect(client.getPublicKey('owner', 'repo')).rejects.toThrow(
      'GitHub Actions secret request timed out',
    );
  });
});
