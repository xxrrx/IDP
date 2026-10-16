import { generateKeyPairSync, sign } from 'node:crypto';

import {
  createGitopsImageUpdater,
  GithubActionsOidcVerifier,
  ImageUpdaterClient,
} from './gitopsImageUpdater';

const sha1 = '1'.repeat(40);
const sha2 = '2'.repeat(40);
const digest = `sha256:${'a'.repeat(64)}`;

function fixture(app = 'orders', service = 'api') {
  let head = { commitSha: 'head-1', treeSha: 'tree-1' };
  const files = [
    {
      path: `apps/${app}/.portal-ownership.json`,
      content: JSON.stringify({ appName: app, appRepositoryId: 123 }),
    },
    {
      path: `apps/${app}/services/${service}/deployment.yaml`,
      content: `spec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: docker.io/acme/${app}-${service}:bootstrap\n`,
    },
    {
      path: `apps/${app}/services/${service}/service.yaml`,
      content: 'unchanged\n',
    },
  ];
  const client = {
    getRepository: jest.fn(),
    getHead: jest.fn(async () => head),
    getFiles: jest.fn(async () => files),
    createCommit: jest.fn(async input => {
      expect(input.files).toHaveLength(1);
      expect(input.files[0].path).toBe(
        `apps/${app}/services/${service}/deployment.yaml`,
      );
      expect(input.files[0].content).toContain(
        `docker.io/acme/${app}-${service}:${sha1}`,
      );
      return 'commit-2';
    }),
    updateBranch: jest.fn(async () => undefined),
    compareCommits: jest.fn(async () => 'ahead'),
  } as unknown as jest.Mocked<ImageUpdaterClient>;
  const verifier = {
    verify: jest.fn(async () => ({
      iss: 'https://token.actions.githubusercontent.com',
      aud: 'aud',
      exp: 9999999999,
      repository: `central/${app}`,
      repository_id: '123',
      ref: 'refs/heads/main',
      sha: sha1,
      run_id: '77',
    })),
  };
  const update = createGitopsImageUpdater({
    owner: 'central',
    repository: 'platform-gitops',
    branch: 'main',
    dockerHubAccount: 'acme',
    audience: 'aud',
    client,
    verifier,
  });
  return {
    update,
    client,
    files,
    setHead: (next: typeof head) => {
      head = next;
    },
  };
}

const request = {
  app: 'orders',
  service: 'api',
  sourceSha: sha1,
  imageDigest: digest,
  runId: '77',
};

describe('central GitOps image updater', () => {
  it('changes only the authorized service image and never force-pushes', async () => {
    const { update, client, files } = fixture();
    await expect(update('Bearer oidc', request)).resolves.toMatchObject({
      state: 'updated',
      commitSha: 'commit-2',
    });
    expect(client.createCommit.mock.calls[0][0].files[0].content).toContain(
      `:${sha1}`,
    );
    expect(files[2].content).toBe('unchanged\n');
    expect(client.updateBranch).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: 'commit-2' }),
    );
  });

  it.each([
    ['wrong repository id', { repository_id: '999' }],
    ['wrong ref', { ref: 'refs/heads/feature' }],
    ['wrong SHA', { sha: sha2 }],
    ['wrong run', { run_id: '88' }],
  ] as Array<[string, Partial<{ repository_id: string; ref: string; sha: string; run_id: string }>]>)(
    'rejects %s from OIDC claims',
    async (_name, override) => {
      const f = fixture();
      (f.client.getFiles as jest.Mock).mockImplementation(async () => {
        const local = f.files;
        if (override.repository_id)
          local[0].content = JSON.stringify({
            appName: 'orders',
            appRepositoryId: 999,
          });
        return local;
      });
      let update = f.update;
      let expectedError = 'Repository ID';
      if (!override.repository_id) {
        const base = fixture();
        const custom = createGitopsImageUpdater({
          owner: 'central',
          repository: 'platform-gitops',
          branch: 'main',
          dockerHubAccount: 'acme',
          audience: 'aud',
          client: base.client,
          verifier: {
            verify: async () => ({
              iss: '',
              aud: 'aud',
              exp: 9999999999,
              repository: 'central/orders',
              repository_id: '123',
              ref: 'refs/heads/main',
              sha: sha1,
              run_id: '77',
              ...override,
            }),
          },
        });
        update = custom;
        expectedError = 'OIDC claims';
      }
      await expect(update('Bearer oidc', request)).rejects.toThrow(
        expectedError,
      );
    },
  );

  it('rejects traversal, foreign images and stale updates', async () => {
    const first = fixture();
    await expect(
      first.update('Bearer oidc', { ...request, service: '../api' }),
    ).rejects.toThrow('DNS-compatible');
    const foreign = fixture();
    foreign.files[1].content = foreign.files[1].content.replace(
      'docker.io/acme/',
      'docker.io/attacker/',
    );
    await expect(foreign.update('Bearer oidc', request)).rejects.toThrow(
      'outside the allowed',
    );
    const stale = fixture();
    stale.files[1].content = stale.files[1].content.replace(
      ':bootstrap',
      `:${sha2}`,
    );
    stale.client.compareCommits.mockResolvedValue('behind');
    await expect(stale.update('Bearer oidc', request)).rejects.toThrow(
      'Stale or divergent',
    );
  });

  it('retries a non-fast-forward against the latest head and is idempotent', async () => {
    const { update, client, files } = fixture();
    client.updateBranch.mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { status: 422 }),
    );
    client.createCommit
      .mockResolvedValueOnce('orphan')
      .mockResolvedValueOnce('commit-3');
    await expect(update('Bearer oidc', request)).resolves.toMatchObject({
      commitSha: 'commit-3',
    });
    expect(client.getHead).toHaveBeenCalledTimes(2);
    files[1].content = files[1].content.replace(':bootstrap', `:${sha1}`);
    await expect(update('Bearer oidc', request)).resolves.toMatchObject({
      state: 'unchanged',
    });
  });

  it('stops when the central GitOps credential loses write permission', async () => {
    const { update, client } = fixture();
    client.updateBranch.mockRejectedValueOnce(
      Object.assign(new Error('GitHub API 403'), { status: 403 }),
    );
    await expect(update('Bearer oidc', request)).rejects.toThrow(
      'GitHub API 403',
    );
    expect(client.getHead).toHaveBeenCalledTimes(1);
    expect(client.updateBranch).toHaveBeenCalledTimes(1);
  });

  it('isolates two services and two apps', async () => {
    for (const [app, service] of [
      ['orders', 'worker'],
      ['billing', 'api'],
    ]) {
      const f = fixture(app, service);
      await f.update('Bearer oidc', { ...request, app, service });
      expect(f.client.createCommit.mock.calls[0][0].files[0].path).toBe(
        `apps/${app}/services/${service}/deployment.yaml`,
      );
    }
  });
});

describe('GitHub Actions OIDC verifier', () => {
  const issuer = 'https://token.actions.githubusercontent.com';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key' };
  const oidcRequest = jest.fn(async (url: string) => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return {
        ok: true,
        json: async () => ({ issuer, jwks_uri: `${issuer}/jwks` }),
      } as Response;
    }
    return { ok: true, json: async () => ({ keys: [jwk] }) } as Response;
  });
  const verifier = new GithubActionsOidcVerifier(oidcRequest as typeof fetch);

  function token(overrides: Record<string, unknown> = {}) {
    const header = Buffer.from(
      JSON.stringify({ alg: 'RS256', kid: 'test-key' }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iss: issuer,
        aud: 'https://idp.example/api/gitops-updater',
        exp: Math.floor(Date.now() / 1000) + 300,
        repository: 'central/orders',
        repository_id: '123',
        ref: 'refs/heads/main',
        sha: sha1,
        run_id: '77',
        ...overrides,
      }),
    ).toString('base64url');
    const signature = sign(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      privateKey,
    ).toString('base64url');
    return `${header}.${payload}.${signature}`;
  }

  it('accepts a signed token with the expected issuer and audience', async () => {
    await expect(
      verifier.verify(token(), 'https://idp.example/api/gitops-updater'),
    ).resolves.toMatchObject({ repository_id: '123', sha: sha1 });
  });

  it('rejects expired, wrong-audience and tampered tokens', async () => {
    const audience = 'https://idp.example/api/gitops-updater';
    await expect(verifier.verify(token({ exp: 1 }), audience)).rejects.toThrow(
      'expired',
    );
    await expect(
      verifier.verify(token({ aud: 'another-service' }), audience),
    ).rejects.toThrow('audience');
    const valid = token();
    const pieces = valid.split('.');
    const changedSignature = Buffer.from(pieces[2], 'base64url');
    changedSignature[0] ^= 1;
    const tampered = `${pieces[0]}.${pieces[1]}.${changedSignature.toString(
      'base64url',
    )}`;
    await expect(verifier.verify(tampered, audience)).rejects.toThrow(
      'signature',
    );
  });
});
