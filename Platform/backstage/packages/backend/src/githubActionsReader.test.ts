import { GithubActionsReader } from './githubActionsReader';
import { PortalProject } from './portalRegistry';

const project = { appRepoId: 42 } as PortalProject;

function requester(urls: string[]): typeof fetch {
  return (async (url: string) => {
    urls.push(url);
    if (url.endsWith('/repositories/42')) {
      return new Response(JSON.stringify({ full_name: 'team/app' }), {
        status: 200,
      });
    }
    if (url.includes('/actions/runs/7/jobs')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          jobs: [
            {
              id: 9,
              name: 'build',
              status: 'completed',
              conclusion: 'success',
              steps: [{ number: 1, name: 'Checkout', conclusion: 'success' }],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        total_count: 1,
        workflow_runs: [
          {
            id: 7,
            name: 'CI',
            status: 'completed',
            conclusion: 'success',
            head_branch: 'main',
            head_sha: 'abcdef1234567890',
            head_commit: { message: 'Build app\nDetails' },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
}

describe('GithubActionsReader', () => {
  it('resolves the immutable repository ID and returns bounded run/job data', async () => {
    const urls: string[] = [];
    const reader = new GithubActionsReader('test-token', requester(urls));
    const runs = await reader.runs(project, 1);
    const jobs = await reader.jobs(project, 7);
    expect(runs.runs[0]).toMatchObject({
      name: 'CI',
      sha: 'abcdef123456',
      message: 'Build app',
      url: 'https://github.com/team/app/actions/runs/7',
    });
    expect(jobs.jobs[0]).toMatchObject({
      name: 'build',
      steps: [
        { number: 1, name: 'Checkout', status: '', conclusion: 'success' },
      ],
    });
    expect(urls).toEqual([
      'https://api.github.com/repositories/42',
      'https://api.github.com/repos/team/app/actions/runs?per_page=20&page=1',
      'https://api.github.com/repositories/42',
      'https://api.github.com/repos/team/app/actions/runs/7/jobs?per_page=100',
    ]);
  });

  it('rejects unlinked projects and invalid IDs without making a request', async () => {
    const urls: string[] = [];
    const reader = new GithubActionsReader('test-token', requester(urls));
    await expect(reader.runs({} as PortalProject, 1)).rejects.toThrow(
      'no linked app repository',
    );
    await expect(reader.runs(project, 0)).rejects.toThrow('Invalid page');
    await expect(reader.jobs(project, -1)).rejects.toThrow('Invalid GitHub ID');
    expect(urls).toEqual(['https://api.github.com/repositories/42']);
  });
});
