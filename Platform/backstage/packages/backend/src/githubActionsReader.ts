import { InputError } from '@backstage/errors';
import { PortalProject } from './portalRegistry';

const API = 'https://api.github.com';
type JsonObject = Record<string, unknown>;
type Requester = typeof fetch;

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function positiveId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1)
    throw new InputError('Invalid GitHub ID');
  return id;
}

export class GithubActionsReader {
  constructor(
    private readonly token: string,
    private readonly requester: Requester = fetch,
  ) {}

  private async get(path: string): Promise<JsonObject> {
    if (!this.token) throw new Error('GitHub Actions reader is not configured');
    const response = await this.requester(`${API}${path}`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'doan-idp-backstage',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub Actions request failed (${response.status})`);
    }
    return object(await response.json());
  }

  private async repository(project: PortalProject): Promise<string> {
    if (!project.appRepoId)
      throw new InputError('Project has no linked app repository ID');
    const repo = await this.get(
      `/repositories/${positiveId(project.appRepoId)}`,
    );
    const fullName = text(repo.full_name);
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
      throw new Error('GitHub repository identity is invalid');
    }
    return fullName;
  }

  async runs(project: PortalProject, page: number) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 50)
      throw new InputError('Invalid page');
    const repository = await this.repository(project);
    const result = await this.get(
      `/repos/${repository}/actions/runs?per_page=20&page=${page}`,
    );
    const runs = Array.isArray(result.workflow_runs)
      ? result.workflow_runs
      : [];
    return {
      repository,
      totalCount: Number(result.total_count) || 0,
      page,
      runs: runs.map(value => {
        const run = object(value);
        const commit = object(run.head_commit);
        return {
          id: positiveId(run.id),
          name: text(run.name),
          status: text(run.status),
          conclusion: text(run.conclusion),
          branch: text(run.head_branch),
          event: text(run.event),
          sha: text(run.head_sha).slice(0, 12),
          message: text(commit.message).split('\n')[0].slice(0, 160),
          createdAt: text(run.created_at),
          updatedAt: text(run.updated_at),
          url: `https://github.com/${repository}/actions/runs/${positiveId(
            run.id,
          )}`,
        };
      }),
    };
  }

  async jobs(project: PortalProject, runId: number) {
    const repository = await this.repository(project);
    const id = positiveId(runId);
    const result = await this.get(
      `/repos/${repository}/actions/runs/${id}/jobs?per_page=100`,
    );
    const jobs = Array.isArray(result.jobs) ? result.jobs : [];
    return {
      totalCount: Number(result.total_count) || 0,
      jobs: jobs.map(value => {
        const job = object(value);
        const steps = Array.isArray(job.steps) ? job.steps : [];
        return {
          id: positiveId(job.id),
          name: text(job.name),
          status: text(job.status),
          conclusion: text(job.conclusion),
          startedAt: text(job.started_at),
          completedAt: text(job.completed_at),
          url: `https://github.com/${repository}/actions/runs/${id}/job/${positiveId(
            job.id,
          )}`,
          steps: steps.map(value => {
            const step = object(value);
            return {
              number: Number(step.number) || 0,
              name: text(step.name),
              status: text(step.status),
              conclusion: text(step.conclusion),
            };
          }),
        };
      }),
    };
  }
}
