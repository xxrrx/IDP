import { TemplateAction } from '@backstage/plugin-scaffolder-node';

import {
  checkCentralGithubCredential,
  createCentralGithubTargetAction,
  guardCentralGithubPublishAction,
} from './scaffolderCentralGithub';

type Output = Record<string, unknown>;

async function runAction(options?: {
  owner?: string;
  credentialConfigured?: boolean;
  repositoryName?: string;
  catalogOwner?: string;
  user?: unknown;
}) {
  const output: Output = {};
  const action = createCentralGithubTargetAction({
    centralOwner: options?.owner ?? 'central-platform',
    credentialConfigured: options?.credentialConfigured ?? true,
  }) as unknown as TemplateAction;

  await action.handler({
    input: {
      repositoryName: options?.repositoryName ?? 'orders-api',
      catalogOwner: options?.catalogOwner ?? 'group:default/platform-team',
    },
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
    output(name: string, value: unknown) {
      output[name] = value;
    },
    task: { id: 'task-123' },
    logger: { info: jest.fn() },
  } as never);

  return output;
}

describe('portal:github:repo-target', () => {
  it.each([401, 403])(
    'rejects GitHub HTTP %s before reserving a project without exposing the credential',
    async status => {
      const token = 'fixture-central-credential';
      const request = jest
        .fn()
        .mockResolvedValue(
          new Response(`remote response containing ${token}`, { status }),
        );
      const registry = { identity: jest.fn(), reserve: jest.fn() };
      const output = jest.fn();
      const action = createCentralGithubTargetAction({
        centralOwner: 'central-platform',
        credentialConfigured: true,
        credentialCheck: () => checkCentralGithubCredential(token, request),
        registry: registry as never,
      }) as unknown as TemplateAction;

      let message = '';
      try {
        await action.handler({
          input: {
            repositoryName: 'orders-api',
            catalogOwner: 'group:default/platform-team',
          },
          user: {
            ref: 'user:default/alice',
            entity: {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'alice' },
              spec: { memberOf: ['platform-team'] },
            },
          },
          output,
          task: { id: 'task-123' },
          logger: { info: jest.fn() },
        } as never);
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toContain('Central GitHub credential validation failed');
      expect(message).not.toContain(token);
      expect(message).not.toContain('remote response');
      expect(registry.identity).not.toHaveBeenCalled();
      expect(registry.reserve).not.toHaveBeenCalled();
      expect(output).not.toHaveBeenCalled();
    },
  );

  it('returns a publish:github repoUrl under the fixed backend owner', async () => {
    await expect(runAction()).resolves.toEqual({
      repoUrl: 'github.com?owner=central-platform&repo=orders-api',
      repositoryOwner: 'central-platform',
      actorEntityRef: 'user:default/alice',
    });
  });

  it('does not allow a repository name to inject a different owner', async () => {
    await expect(
      runAction({ repositoryName: 'orders&owner=attacker' }),
    ).rejects.toThrow('Invalid GitHub repository name');
  });

  it('fails closed when the central owner is missing', async () => {
    await expect(runAction({ owner: ' ' })).rejects.toThrow(
      'Central GitHub publishing owner is not configured correctly',
    );
  });

  it('fails before publishing when the central credential is missing', async () => {
    await expect(runAction({ credentialConfigured: false })).rejects.toThrow(
      'Central GitHub publishing credential is not configured',
    );
  });

  it('rejects a catalog owner group the actor does not belong to', async () => {
    await expect(
      runAction({ catalogOwner: 'group:default/other-team' }),
    ).rejects.toThrow('not a member of the owner group');
  });

  it('rejects a User ref as catalog owner', async () => {
    await expect(
      runAction({ catalogOwner: 'user:default/alice' }),
    ).rejects.toThrow('Catalog owner must be a valid Group entity ref');
  });

  it.each([
    ['anonymous', undefined],
    ['unknown actor without a catalog entity', { ref: 'user:default/unknown' }],
    [
      'mismatched actor and catalog entity',
      {
        ref: 'user:default/mallory',
        entity: {
          apiVersion: 'backstage.io/v1alpha1',
          kind: 'User',
          metadata: { name: 'alice' },
          spec: { memberOf: ['platform-team'] },
        },
      },
    ],
    [
      'guest',
      {
        ref: 'user:default/guest',
        entity: {
          apiVersion: 'backstage.io/v1alpha1',
          kind: 'User',
          metadata: { name: 'guest' },
          spec: { memberOf: ['guests'] },
        },
      },
    ],
  ])('rejects %s', async (_case, user) => {
    await expect(runAction({ user })).rejects.toThrow(
      /catalog-resolved user|required|not authorized/,
    );
  });
});

describe('guarded publish:github', () => {
  const catalogUser = {
    ref: 'user:default/alice',
    entity: {
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'User',
      metadata: { name: 'alice' },
      spec: { memberOf: ['platform-team'] },
    },
  };

  function context(
    input: Record<string, unknown>,
    user: unknown = catalogUser,
  ) {
    return {
      input: { sourcePath: './app', ...input },
      user,
      task: { id: 'task-456' },
      logger: { info: jest.fn() },
    } as never;
  }

  it('delegates a fixed-owner target to the installed publisher', async () => {
    const handler = jest.fn().mockResolvedValue(undefined);
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      { centralOwner: 'central-platform', credentialConfigured: true },
    );
    const ctx = context({
      repoUrl: 'github.com?owner=central-platform&repo=orders-api',
    });

    await guarded.handler(ctx);

    expect(handler).toHaveBeenCalledWith(ctx);
  });

  it('stops before inspecting or publishing when central credential validation fails', async () => {
    const handler = jest.fn();
    const inspect = jest.fn();
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      {
        centralOwner: 'central-platform',
        credentialConfigured: true,
        credentialCheck: async () => {
          throw new Error('Central GitHub credential validation failed');
        },
        existingRepositoryClient: { inspect },
      },
    );

    await expect(
      guarded.handler(
        context({
          repoUrl: 'github.com?owner=central-platform&repo=orders-api',
        }),
      ),
    ).rejects.toThrow('Central GitHub credential validation failed');
    expect(inspect).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('reuses an existing app repository owned by one of the actor groups', async () => {
    const handler = jest.fn();
    const output = jest.fn();
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      {
        centralOwner: 'central-platform',
        credentialConfigured: true,
        existingRepositoryClient: {
          inspect: async () => ({
            htmlUrl: 'https://github.com/central-platform/orders-api',
            defaultBranch: 'main',
            commitSha: 'existing-sha',
            templateRoot: 'app\n',
            provisioningTask: 'task-456\n',
            catalogInfo: 'spec:\n  owner: group:default/platform-team\n',
          }),
        },
      },
    );
    const ctx = context({
      repoUrl: 'github.com?owner=central-platform&repo=orders-api',
    }) as unknown as { output: jest.Mock };
    ctx.output = output;

    await guarded.handler(ctx as never);

    expect(handler).not.toHaveBeenCalled();
    expect(output.mock.calls).toEqual([
      ['remoteUrl', 'https://github.com/central-platform/orders-api'],
      [
        'repoContentsUrl',
        'https://github.com/central-platform/orders-api/blob/main',
      ],
      ['commitHash', 'existing-sha'],
    ]);
  });

  it('rejects an existing app repository owned by another request', async () => {
    const handler = jest.fn();
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      {
        centralOwner: 'central-platform',
        credentialConfigured: true,
        existingRepositoryClient: {
          inspect: async () => ({
            htmlUrl: 'https://github.com/central-platform/orders-api',
            defaultBranch: 'main',
            commitSha: 'foreign-sha',
            templateRoot: 'app\n',
            provisioningTask: 'another-task\n',
            catalogInfo: 'spec:\n  owner: group:default/other-team\n',
          }),
        },
      },
    );

    await expect(
      guarded.handler(
        context({
          repoUrl: 'github.com?owner=central-platform&repo=orders-api',
        }),
      ),
    ).rejects.toThrow(
      /repository collision.*taskId=task-456, phase=inspect-existing.*without overwriting/,
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('reports an existing-repository inspection failure without upstream details', async () => {
    const handler = jest.fn();
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      {
        centralOwner: 'central-platform',
        credentialConfigured: true,
        existingRepositoryClient: {
          inspect: async () => {
            throw new Error('upstream-secret-response-body');
          },
        },
      },
    );
    const execution = guarded.handler(
      context({ repoUrl: 'github.com?owner=central-platform&repo=orders-api' }),
    );
    await expect(execution).rejects.toThrow(
      /taskId=task-456, phase=inspect-existing.*Repository state: unknown; this target URL does not confirm that the repository exists.*Incomplete work: publish or same-task reuse confirmation, secret provisioning and catalog registration.*retrying this task/,
    );
    await expect(execution).rejects.not.toThrow(
      'upstream-secret-response-body',
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not present a failed publish target URL as proof of creation', async () => {
    const handler = jest
      .fn()
      .mockRejectedValue(new Error('private upstream response'));
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      { centralOwner: 'central-platform', credentialConfigured: true },
    );
    const execution = guarded.handler(
      context({ repoUrl: 'github.com?owner=central-platform&repo=orders-api' }),
    );

    await expect(execution).rejects.toThrow(
      /taskId=task-456, phase=publish, repository=https:\/\/github.com\/central-platform\/orders-api.*Repository state: unknown; this target URL does not confirm creation.*Incomplete work: publish confirmation, secret provisioning and catalog registration.*Inspect its task marker.*retry the same task/,
    );
    await expect(execution).rejects.not.toThrow('private upstream response');
  });

  it.each([
    [
      'owner override',
      { repoUrl: 'github.com?owner=attacker&repo=orders-api' },
      /configured central owner/,
    ],
    [
      'caller token',
      {
        repoUrl: 'github.com?owner=central-platform&repo=orders-api',
        token: 'developer-token',
      },
      /caller-supplied GitHub token/,
    ],
    [
      'duplicate owner fields',
      {
        repoUrl:
          'github.com?owner=central-platform&owner=attacker&repo=orders-api',
      },
      /configured central owner/,
    ],
    [
      'duplicate repository fields',
      {
        repoUrl:
          'github.com?owner=central-platform&repo=orders-api&repo=attacker',
      },
      /configured central owner/,
    ],
    [
      'encoded repository path',
      { repoUrl: 'github.com?owner=central-platform&repo=..%2Fattacker' },
      /configured central owner/,
    ],
    [
      'URL credentials',
      {
        repoUrl:
          'user:password@github.com?owner=central-platform&repo=orders-api',
      },
      /configured central owner/,
    ],
    [
      'unexpected path',
      {
        repoUrl: 'github.com/attacker?owner=central-platform&repo=orders-api',
      },
      /configured central owner/,
    ],
    [
      'unexpected query field',
      {
        repoUrl:
          'github.com?owner=central-platform&repo=orders-api&organization=attacker',
      },
      /configured central owner/,
    ],
  ])('rejects %s before invoking GitHub', async (_name, input, error) => {
    const handler = jest.fn().mockResolvedValue(undefined);
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      { centralOwner: 'central-platform', credentialConfigured: true },
    );

    await expect(guarded.handler(context(input))).rejects.toThrow(error);
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects an unknown actor before invoking GitHub', async () => {
    const handler = jest.fn().mockResolvedValue(undefined);
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      { centralOwner: 'central-platform', credentialConfigured: true },
    );

    await expect(
      guarded.handler(
        context(
          { repoUrl: 'github.com?owner=central-platform&repo=orders-api' },
          { ref: 'user:default/unknown' },
        ),
      ),
    ).rejects.toThrow('catalog-resolved user');
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects an actor whose only catalog group is guests', async () => {
    const handler = jest.fn().mockResolvedValue(undefined);
    const guarded = guardCentralGithubPublishAction(
      { id: 'publish:github', handler } as TemplateAction,
      { centralOwner: 'central-platform', credentialConfigured: true },
    );

    await expect(
      guarded.handler(
        context(
          { repoUrl: 'github.com?owner=central-platform&repo=orders-api' },
          {
            ref: 'user:default/limited',
            entity: {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'limited' },
              spec: { memberOf: ['guests'] },
            },
          },
        ),
      ),
    ).rejects.toThrow('no catalog owner group');
    expect(handler).not.toHaveBeenCalled();
  });
});
