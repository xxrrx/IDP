import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

import { InputError } from '@backstage/errors';
import {
  parseEntityRef,
  stringifyEntityRef,
  UserEntity,
} from '@backstage/catalog-model';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';

import { DNS_NAME_PATTERN } from './scaffolderMicroserviceInput';
import { PortalRegistry } from './portalRegistry';

export type GitopsFile = { path: string; content: string };
export type GitopsHead = { commitSha: string; treeSha: string };

export interface SharedGitopsClient {
  getRepository(
    owner: string,
    repo: string,
  ): Promise<{ id: number; owner: string; name: string; htmlUrl: string }>;
  getHead(owner: string, repo: string, branch: string): Promise<GitopsHead>;
  getFiles(
    owner: string,
    repo: string,
    prefix: string,
    ref: string,
  ): Promise<GitopsFile[]>;
  createCommit(input: {
    owner: string;
    repo: string;
    branch: string;
    parent: GitopsHead;
    message: string;
    files: GitopsFile[];
  }): Promise<string>;
  updateBranch(input: {
    owner: string;
    repo: string;
    branch: string;
    commitSha: string;
  }): Promise<void>;
}

type Request = (path: string, init?: RequestInit) => Promise<any>;

export class GithubSharedGitopsClient implements SharedGitopsClient {
  private readonly request: Request;

  constructor(token: string, request: typeof fetch = fetch) {
    if (!token.trim()) throw new InputError('Shared GitOps token is missing');
    this.request = async (path, init) => {
      const response = await request(`https://api.github.com${path}`, {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...init?.headers,
        },
      });
      if (!response.ok) {
        const error = new Error(`GitHub API ${response.status}`) as Error & {
          status?: number;
        };
        error.status = response.status;
        throw error;
      }
      return response.status === 204 ? undefined : response.json();
    };
  }

  async getHead(owner: string, repo: string, branch: string) {
    const ref = await this.request(
      `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    const commit = await this.request(
      `/repos/${owner}/${repo}/git/commits/${ref.object.sha}`,
    );
    return { commitSha: ref.object.sha, treeSha: commit.tree.sha };
  }

  async getRepository(owner: string, repo: string) {
    const repository = await this.request(`/repos/${owner}/${repo}`);
    return {
      id: repository.id,
      owner: repository.owner.login,
      name: repository.name,
      htmlUrl: repository.html_url,
    };
  }

  async getFiles(owner: string, repo: string, prefix: string, ref: string) {
    const tree = await this.request(
      `/repos/${owner}/${repo}/git/trees/${ref}?recursive=1`,
    );
    if (tree.truncated) {
      throw new Error('GitHub returned a truncated repository tree');
    }
    const entries = tree.tree.filter(
      (entry: any) =>
        entry.type === 'blob' &&
        (entry.path === prefix || entry.path.startsWith(`${prefix}/`)),
    );
    return Promise.all(
      entries.map(async (entry: any) => {
        const blob = await this.request(
          `/repos/${owner}/${repo}/git/blobs/${entry.sha}`,
        );
        return {
          path: entry.path,
          content: Buffer.from(blob.content, 'base64').toString('utf8'),
        };
      }),
    );
  }

  async createCommit(input: {
    owner: string;
    repo: string;
    parent: GitopsHead;
    message: string;
    files: GitopsFile[];
  }) {
    const treeEntries = await Promise.all(
      input.files.map(async file => {
        const blob = await this.request(
          `/repos/${input.owner}/${input.repo}/git/blobs`,
          {
            method: 'POST',
            body: JSON.stringify({ content: file.content, encoding: 'utf-8' }),
          },
        );
        return { path: file.path, mode: '100644', type: 'blob', sha: blob.sha };
      }),
    );
    const tree = await this.request(
      `/repos/${input.owner}/${input.repo}/git/trees`,
      {
        method: 'POST',
        body: JSON.stringify({
          base_tree: input.parent.treeSha,
          tree: treeEntries,
        }),
      },
    );
    const commit = await this.request(
      `/repos/${input.owner}/${input.repo}/git/commits`,
      {
        method: 'POST',
        body: JSON.stringify({
          message: input.message,
          tree: tree.sha,
          parents: [input.parent.commitSha],
        }),
      },
    );
    return commit.sha;
  }

  async updateBranch(input: {
    owner: string;
    repo: string;
    branch: string;
    commitSha: string;
  }) {
    await this.request(
      `/repos/${input.owner}/${input.repo}/git/refs/heads/${encodeURIComponent(
        input.branch,
      )}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ sha: input.commitSha, force: false }),
      },
    );
  }
}

async function collectFiles(
  root: string,
  current = root,
): Promise<GitopsFile[]> {
  const result: GitopsFile[] = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const absolute = resolve(current, entry.name);
    if (entry.isSymbolicLink()) {
      throw new InputError('GitOps source must not contain symbolic links');
    }
    if (entry.isDirectory())
      result.push(...(await collectFiles(root, absolute)));
    else if (entry.isFile()) {
      result.push({
        path: relative(root, absolute).replaceAll('\\', '/'),
        content: await readFile(absolute, 'utf8'),
      });
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

function equalFiles(left: GitopsFile[], right: GitopsFile[]) {
  const normalize = (files: GitopsFile[]) =>
    [...files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(file => `${file.path}\0${file.content}`);
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function authorizeCatalogOwner(
  ctx: { user?: { ref?: string; entity?: UserEntity } },
  requestedOwner: string,
) {
  const actorRef = ctx.user?.ref?.toLowerCase();
  const actor = ctx.user?.entity;
  if (!actorRef || !actor || actor.kind.toLowerCase() !== 'user') {
    throw new InputError(
      'A catalog-resolved user is required to reserve GitOps state',
    );
  }
  if (stringifyEntityRef(actor).toLowerCase() !== actorRef) {
    throw new InputError('The GitOps reservation actor is not authorized');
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
  if (!catalogOwner.startsWith('group:')) {
    throw new InputError('Catalog owner must be a valid Group entity ref');
  }
  const memberships = [
    ...(actor.relations ?? [])
      .filter(relation => relation.type === 'memberOf')
      .map(relation => relation.targetRef),
    ...(actor.spec?.memberOf ?? []).map(String),
  ].map(membership =>
    stringifyEntityRef(
      parseEntityRef(membership, {
        defaultKind: 'Group',
        defaultNamespace: actor.metadata.namespace ?? 'default',
      }),
    ).toLowerCase(),
  );
  if (!memberships.includes(catalogOwner)) {
    throw new InputError(
      'The GitOps reservation actor is not a member of the catalog owner',
    );
  }
  return { actorRef, catalogOwner };
}

export function createReserveSharedGitopsPathAction(options: {
  owner?: string;
  repository?: string;
  branch?: string;
  client?: SharedGitopsClient;
  token?: string;
  maxAttempts?: number;
  registry?: PortalRegistry;
}) {
  return createTemplateAction({
    id: 'portal:microservice:reserve-gitops-path',
    description:
      'Reserves one app path in the centrally configured GitOps repository.',
    schema: {
      input: {
        appName: z => z.string().min(2).max(40),
        catalogOwner: z => z.string().min(1),
        appRepositoryUrl: z => z.string().url(),
        sourcePath: z => z.string().default('./gitops'),
      },
      output: {
        repositoryUrl: z => z.string(),
        gitopsPath: z => z.string(),
        commitSha: z => z.string(),
        reservationState: z => z.enum(['created', 'already-reserved']),
      },
    },
    async handler(ctx) {
      const owner = options.owner?.trim();
      const repo = options.repository?.trim();
      const branch = options.branch?.trim() || 'main';
      if (!owner || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) {
        throw new InputError(
          'Central GitHub owner is not configured correctly',
        );
      }
      if (!repo || !/^[A-Za-z0-9._-]{1,100}$/.test(repo)) {
        throw new InputError(
          'Shared GitOps repository is not configured correctly',
        );
      }
      if (!DNS_NAME_PATTERN.test(ctx.input.appName)) {
        throw new InputError(
          'App name must be a lowercase DNS-compatible name',
        );
      }
      if (
        ctx.input.sourcePath !== './gitops' &&
        ctx.input.sourcePath !== 'gitops'
      ) {
        throw new InputError('GitOps sourcePath must be ./gitops');
      }
      const expectedAppUrl = `https://github.com/${owner}/${ctx.input.appName}`;
      if (ctx.input.appRepositoryUrl.replace(/\.git$/, '') !== expectedAppUrl) {
        throw new InputError(
          'Application repository does not match the central app target',
        );
      }
      const { actorRef, catalogOwner } = authorizeCatalogOwner(
        ctx,
        ctx.input.catalogOwner,
      );

      const gitopsPath = `apps/${ctx.input.appName}`;
      const sourceRoot = resolve(ctx.workspacePath, 'gitops', gitopsPath);
      let local: GitopsFile[];
      try {
        local = (await collectFiles(sourceRoot)).map(file => ({
          ...file,
          path: `${gitopsPath}/${file.path}`,
        }));
      } catch (error) {
        if (error instanceof InputError) throw error;
        throw new InputError(
          `Cannot read rendered GitOps source '${gitopsPath}': ${String(
            error,
          )}`,
        );
      }
      if (local.length === 0)
        throw new InputError('Rendered GitOps app path is empty');
      const client =
        options.client ?? new GithubSharedGitopsClient(options.token ?? '');
      const repositoryUrl = `https://github.com/${owner}/${repo}`;
      const maxAttempts = options.maxAttempts ?? 3;
      const recoveryContext = (phase: string, action: string) =>
        `taskId=${ctx.task.id}, phase=${phase}, repository=${repositoryUrl}, path=${gitopsPath}. ${action}`;

      let appRepository: Awaited<
        ReturnType<SharedGitopsClient['getRepository']>
      >;
      try {
        appRepository = await client.getRepository(owner, ctx.input.appName);
      } catch (error) {
        throw new InputError(
          `Application repository verification failed before any GitOps write (${recoveryContext(
            'verify-app-repository',
            'Restore repository read access and retry GitOps reservation',
          )})`,
        );
      }
      if (
        appRepository.owner.toLowerCase() !== owner.toLowerCase() ||
        appRepository.name !== ctx.input.appName ||
        appRepository.htmlUrl.replace(/\.git$/, '') !== expectedAppUrl
      ) {
        throw new InputError(
          'Verified application repository identity does not match the request',
        );
      }
      if (options.registry) {
        const identity = await options.registry.identity(actorRef);
        const project = await options.registry.authorizedProject(
          identity,
          ctx.input.appName,
        );
        await options.registry.configureProject(identity, ctx.input.appName, {
          appRepoId: appRepository.id,
          environment: project.environment,
          services: project.services,
        });
      }
      const marker: GitopsFile = {
        path: `${gitopsPath}/.portal-ownership.json`,
        content: `${JSON.stringify(
          {
            appName: ctx.input.appName,
            appRepository: expectedAppUrl,
            appRepositoryId: appRepository.id,
          },
          null,
          2,
        )}\n`,
      };
      if (local.some(file => file.path === marker.path)) {
        throw new InputError(
          'Rendered GitOps source contains the reserved ownership marker',
        );
      }
      const desired = [...local, marker];

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        let head: GitopsHead;
        try {
          head = await client.getHead(owner, repo, branch);
        } catch (error) {
          throw new InputError(
            `Shared GitOps reservation failed before any write (${recoveryContext(
              'get-head',
              'Restore shared repository read access and retry this step',
            )})`,
          );
        }
        let existing: GitopsFile[];
        try {
          existing = await client.getFiles(
            owner,
            repo,
            gitopsPath,
            head.treeSha,
          );
        } catch (error) {
          throw new InputError(
            `Shared GitOps reservation failed before any write (${recoveryContext(
              'inspect-path',
              'Restore shared path read access and retry this step',
            )})`,
          );
        }
        if (existing.length > 0) {
          const existingMarker = existing.find(
            file => file.path === marker.path,
          );
          if (
            existingMarker?.content === marker.content &&
            equalFiles(existing, desired)
          ) {
            ctx.output('repositoryUrl', repositoryUrl);
            ctx.output('gitopsPath', gitopsPath);
            ctx.output('commitSha', head.commitSha);
            ctx.output('reservationState', 'already-reserved');
            ctx.logger.info('Reused owned shared GitOps app path', {
              taskId: ctx.task.id,
              actorEntityRef: actorRef,
              catalogOwner,
              appRepositoryId: appRepository.id,
              gitopsPath,
            });
            return;
          }
          throw new InputError(
            `Shared GitOps path '${gitopsPath}' already exists with different ownership or content (${recoveryContext(
              'collision',
              'Do not overwrite or delete it; choose a new app name or resolve ownership manually',
            )})`,
          );
        }

        let commitSha: string;
        try {
          commitSha = await client.createCommit({
            owner,
            repo,
            branch,
            parent: head,
            message: `Reserve ${gitopsPath} for ${ctx.input.appName}`,
            files: desired,
          });
        } catch (error) {
          throw new InputError(
            `Shared GitOps reservation failed without moving the branch ref (${recoveryContext(
              'create-commit',
              'Restore shared repository write access and retry this step',
            )})`,
          );
        }
        try {
          await client.updateBranch({ owner, repo, branch, commitSha });
          ctx.output('repositoryUrl', repositoryUrl);
          ctx.output('gitopsPath', gitopsPath);
          ctx.output('commitSha', commitSha);
          ctx.output('reservationState', 'created');
          ctx.logger.info('Reserved shared GitOps app path', {
            taskId: ctx.task.id,
            actorEntityRef: actorRef,
            catalogOwner,
            appRepositoryId: appRepository.id,
            gitopsPath,
            commitSha,
          });
          return;
        } catch (error) {
          if (
            (error as { status?: number }).status !== 422 ||
            attempt === maxAttempts
          ) {
            throw new InputError(
              `Shared GitOps reservation failed without moving the branch ref (${recoveryContext(
                'update-ref',
                `No path was reserved; retry from the latest head. candidateCommit=${commitSha}`,
              )})`,
            );
          }
        }
      }
    },
  });
}
