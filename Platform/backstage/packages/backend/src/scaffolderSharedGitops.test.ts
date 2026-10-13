import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TemplateAction } from '@backstage/plugin-scaffolder-node';

import {
  createReserveSharedGitopsPathAction,
  GitopsFile,
  GitopsHead,
  SharedGitopsClient,
} from './scaffolderSharedGitops';

class MockGitopsClient implements SharedGitopsClient {
  head: GitopsHead = { commitSha: 'head-1', treeSha: 'tree-1' };
  files: GitopsFile[] = [];
  commits: Array<{ parent: GitopsHead; files: GitopsFile[]; sha: string }> = [];
  updateFailures: Array<Error & { status?: number }> = [];

  async getRepository(_owner: string, repo: string) {
    return {
      id: 12345,
      owner: 'central-platform',
      name: repo,
      htmlUrl: `https://github.com/central-platform/${repo}`,
    };
  }

  async getHead() {
    return this.head;
  }

  async getFiles(_owner: string, _repo: string, prefix: string) {
    return this.files.filter(
      file => file.path === prefix || file.path.startsWith(`${prefix}/`),
    );
  }

  async createCommit(input: { parent: GitopsHead; files: GitopsFile[] }) {
    const sha = `commit-${this.commits.length + 1}`;
    this.commits.push({ parent: input.parent, files: input.files, sha });
    return sha;
  }

  async updateBranch(input: { commitSha: string }) {
    const failure = this.updateFailures.shift();
    if (failure) {
      this.head = { commitSha: 'concurrent-head', treeSha: 'concurrent-tree' };
      throw failure;
    }
    const commit = this.commits.find(
      candidate => candidate.sha === input.commitSha,
    )!;
    this.files.push(...commit.files);
    this.head = {
      commitSha: input.commitSha,
      treeSha: `${input.commitSha}-tree`,
    };
  }
}

async function workspace(appName = 'orders') {
  const root = await mkdtemp(join(tmpdir(), 'shared-gitops-'));
  const appRoot = join(root, `gitops/apps/${appName}`);
  await mkdir(join(appRoot, 'services/api'), { recursive: true });
  await writeFile(
    join(appRoot, 'kustomization.yaml'),
    'resources:\n  - services/api\n',
  );
  await writeFile(
    join(appRoot, 'services/api/deployment.yaml'),
    'kind: Deployment\n',
  );
  return { root, appRoot };
}

async function run(client: MockGitopsClient, root: string) {
  const output: Record<string, unknown> = {};
  const action = createReserveSharedGitopsPathAction({
    owner: 'central-platform',
    repository: 'platform-gitops',
    branch: 'main',
    client,
  }) as unknown as TemplateAction;
  await action.handler({
    workspacePath: root,
    input: {
      appName: 'orders',
      catalogOwner: 'group:default/platform-team',
      appRepositoryUrl: 'https://github.com/central-platform/orders',
      sourcePath: './gitops',
    },
    output(name: string, value: unknown) {
      output[name] = value;
    },
    task: { id: 'task-k02' },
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

describe('portal:microservice:reserve-gitops-path', () => {
  it('commits only the derived app path with an ownership marker', async () => {
    const client = new MockGitopsClient();
    const { root } = await workspace();

    await expect(run(client, root)).resolves.toEqual({
      repositoryUrl: 'https://github.com/central-platform/platform-gitops',
      gitopsPath: 'apps/orders',
      commitSha: 'commit-1',
      reservationState: 'created',
    });
    expect(client.commits[0].files.map(file => file.path)).toEqual([
      'apps/orders/kustomization.yaml',
      'apps/orders/services/api/deployment.yaml',
      'apps/orders/.portal-ownership.json',
    ]);
    expect(
      client.commits[0].files.every(file =>
        file.path.startsWith('apps/orders/'),
      ),
    ).toBe(true);
  });

  it('returns idempotent success only for identical content and ownership', async () => {
    const client = new MockGitopsClient();
    const { root } = await workspace();
    await run(client, root);

    await expect(run(client, root)).resolves.toEqual({
      repositoryUrl: 'https://github.com/central-platform/platform-gitops',
      gitopsPath: 'apps/orders',
      commitSha: 'commit-1',
      reservationState: 'already-reserved',
    });
    expect(client.commits).toHaveLength(1);
  });

  it('rejects existing content with missing or different ownership', async () => {
    const client = new MockGitopsClient();
    client.files = [{ path: 'apps/orders/README.md', content: 'someone else' }];
    const { root } = await workspace();

    await expect(run(client, root)).rejects.toThrow(
      'already exists with different ownership or content',
    );
    expect(client.commits).toHaveLength(0);
  });

  it('requires a catalog actor who belongs to the requested owner group', async () => {
    const client = new MockGitopsClient();
    const { root } = await workspace();
    const action = createReserveSharedGitopsPathAction({
      owner: 'central-platform',
      repository: 'platform-gitops',
      client,
    }) as unknown as TemplateAction;
    const input = {
      appName: 'orders',
      catalogOwner: 'group:default/platform-team',
      appRepositoryUrl: 'https://github.com/central-platform/orders',
      sourcePath: './gitops',
    };

    await expect(
      action.handler({ workspacePath: root, input } as never),
    ).rejects.toThrow('catalog-resolved user');
    await expect(
      action.handler({
        workspacePath: root,
        input,
        user: {
          ref: 'user:default/alice',
          entity: {
            apiVersion: 'backstage.io/v1alpha1',
            kind: 'User',
            metadata: { name: 'alice' },
            spec: { memberOf: ['other-team'] },
          },
        },
      } as never),
    ).rejects.toThrow('not a member of the catalog owner');
  });

  it('verifies the immutable app repository identity before writing', async () => {
    const client = new MockGitopsClient();
    client.getRepository = async () => ({
      id: 999,
      owner: 'central-platform',
      name: 'different-repository',
      htmlUrl: 'https://github.com/central-platform/different-repository',
    });
    const { root } = await workspace();

    await expect(run(client, root)).rejects.toThrow(
      'Verified application repository identity does not match',
    );
    expect(client.commits).toHaveLength(0);
  });

  it('retries a non-fast-forward update from a fresh head', async () => {
    const client = new MockGitopsClient();
    const conflict = new Error('non-fast-forward') as Error & {
      status?: number;
    };
    conflict.status = 422;
    client.updateFailures.push(conflict);
    const { root } = await workspace();

    await expect(run(client, root)).resolves.toMatchObject({
      commitSha: 'commit-2',
      reservationState: 'created',
    });
    expect(client.commits.map(commit => commit.parent.commitSha)).toEqual([
      'head-1',
      'concurrent-head',
    ]);
  });

  it('reports that a candidate commit did not move the branch ref', async () => {
    const client = new MockGitopsClient();
    const failure = new Error('forbidden') as Error & { status?: number };
    failure.status = 403;
    client.updateFailures.push(failure);
    const { root } = await workspace();

    await expect(run(client, root)).rejects.toThrow(
      /without moving the branch ref.*candidateCommit=commit-1/,
    );
  });

  it('rejects source overrides, repository spoofing, and symlinks', async () => {
    const client = new MockGitopsClient();
    const { root, appRoot } = await workspace();
    const action = createReserveSharedGitopsPathAction({
      owner: 'central-platform',
      repository: 'platform-gitops',
      client,
    }) as unknown as TemplateAction;
    const context = (input: Record<string, unknown>) =>
      ({ workspacePath: root, input } as never);

    await expect(
      action.handler(
        context({
          appName: 'orders',
          catalogOwner: 'group:default/platform-team',
          appRepositoryUrl: 'https://github.com/central-platform/orders',
          sourcePath: '../other',
        }),
      ),
    ).rejects.toThrow('sourcePath must be ./gitops');
    await expect(
      action.handler(
        context({
          appName: 'orders',
          catalogOwner: 'group:default/platform-team',
          appRepositoryUrl: 'https://github.com/attacker/orders',
          sourcePath: './gitops',
        }),
      ),
    ).rejects.toThrow('does not match the central app target');

    await symlink('/etc/passwd', join(appRoot, 'secret-link'));
    await expect(run(client, root)).rejects.toThrow('symbolic links');
  });
});
