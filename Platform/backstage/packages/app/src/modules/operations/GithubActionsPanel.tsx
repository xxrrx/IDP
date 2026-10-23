import { useCallback, useEffect, useState } from 'react';
import {
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/core-plugin-api';
import {
  Content,
  InfoCard,
  Progress,
  ResponseErrorPanel,
} from '@backstage/core-components';
import {
  Button,
  Collapse,
  Link,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@material-ui/core';

type Run = {
  id: number;
  name: string;
  status: string;
  conclusion: string;
  branch: string;
  sha: string;
  message: string;
  createdAt: string;
  url: string;
};
type Job = {
  id: number;
  name: string;
  status: string;
  conclusion: string;
  url: string;
  steps: { number: number; name: string; status: string; conclusion: string }[];
};
type RunsResult = {
  repository: string;
  totalCount: number;
  page: number;
  runs: Run[];
};
type JobsResult = { totalCount: number; jobs: Job[] };
type DockerStatus = {
  state: string;
  health?: string;
  sourceSha?: string;
  imageId?: string;
  imageDigest?: string;
  imageRepository?: string;
  startedAt?: string;
  observedAt: string;
};

function outcome(status: string, conclusion: string) {
  return conclusion || status || 'unknown';
}

export function GithubActionsPanel({
  appName,
  owner,
  isMonolithic = false,
}: {
  appName: string;
  owner?: string;
  isMonolithic?: boolean;
}) {
  const discovery = useApi(discoveryApiRef);
  const client = useApi(fetchApiRef);
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<RunsResult>();
  const [selected, setSelected] = useState<number>();
  const [jobs, setJobs] = useState<JobsResult>();
  const [loading, setLoading] = useState(true);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [error, setError] = useState<Error>();
  const [docker, setDocker] = useState<DockerStatus>();
  const [hasDockerStatus, setHasDockerStatus] = useState(false);
  const [dockerError, setDockerError] = useState(false);
  const [dockerLoading, setDockerLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    setResult(undefined);
    try {
      const base = await discovery.getBaseUrl('ai-ops');
      const response = await client.fetch(
        `${base}/projects/${encodeURIComponent(
          appName,
        )}/actions/runs?page=${page}`,
      );
      if (!response.ok)
        throw new Error(
          `Could not load GitHub Actions runs (${response.status})`,
        );
      setResult(await response.json());
    } catch (cause) {
      setError(
        cause instanceof Error ? cause : new Error('Could not load runs'),
      );
    } finally {
      setLoading(false);
    }
  }, [appName, client, discovery, page]);

  useEffect(() => {
    setSelected(undefined);
    setJobs(undefined);
    load();
  }, [load]);

  const loadDocker = useCallback(async () => {
    setDockerLoading(true);
    setDockerError(false);
    setDocker(undefined);
    try {
      const base = await discovery.getBaseUrl('ai-ops');
      const response = await client.fetch(
        `${base}/projects/${encodeURIComponent(appName)}/monolithic/status`,
      );
      if (!response.ok) throw new Error('Docker status unavailable');
      const status: DockerStatus = await response.json();
      setDocker(status);
      setHasDockerStatus(status.state !== 'unallocated');
    } catch {
      setDockerError(true);
    } finally {
      setDockerLoading(false);
    }
  }, [appName, client, discovery]);

  useEffect(() => {
    setHasDockerStatus(false);
    loadDocker();
  }, [loadDocker]);

  async function selectRun(id: number) {
    if (selected === id) {
      setSelected(undefined);
      setJobs(undefined);
      return;
    }
    setSelected(id);
    setJobs(undefined);
    setJobsLoading(true);
    setError(undefined);
    try {
      const base = await discovery.getBaseUrl('ai-ops');
      const response = await client.fetch(
        `${base}/projects/${encodeURIComponent(
          appName,
        )}/actions/runs/${id}/jobs`,
      );
      if (!response.ok)
        throw new Error(`Could not load run jobs (${response.status})`);
      setJobs(await response.json());
    } catch (cause) {
      setError(
        cause instanceof Error ? cause : new Error('Could not load jobs'),
      );
    } finally {
      setJobsLoading(false);
    }
  }

  const latestMain =
    page === 1 && !loading && !error
      ? result?.runs.find(run => run.branch === 'main')
      : undefined;

  return (
    <Content>
      {(isMonolithic || hasDockerStatus) && (
        <InfoCard title="Docker deployment">
          {owner && (
            <Typography>
              Catalog owner: <strong>{owner}</strong>
            </Typography>
          )}
          {dockerLoading && <Progress />}
          {dockerError && (
            <Typography role="alert">
              Live Docker status is unavailable. Retry or check the deployment
              host.
            </Typography>
          )}
          {docker && docker.state !== 'unallocated' && (
            <>
              <Typography>
                Container: <strong>{docker.state}</strong>
                {docker.health ? ` · ${docker.health}` : ''}
              </Typography>
              {docker.sourceSha && (
                <Typography>Running source SHA: {docker.sourceSha}</Typography>
              )}
              {docker.sourceSha && latestMain && (
                <Typography>
                  Latest main workflow: {latestMain.sha} (
                  {outcome(latestMain.status, latestMain.conclusion)}).{' '}
                  {docker.sourceSha.startsWith(latestMain.sha)
                    ? 'Source SHA matches; compare the running image digest with the release digest in the build job.'
                    : 'Host SHA differs from this commit; inspect the build and deploy jobs below.'}
                </Typography>
              )}
              {docker.imageId && (
                <Typography>Running image ID: {docker.imageId}</Typography>
              )}
              {docker.imageDigest && (
                <Typography>
                  Running image digest: {docker.imageDigest}
                </Typography>
              )}
              {docker.startedAt && (
                <Typography>
                  Started: {new Date(docker.startedAt).toLocaleString()}
                </Typography>
              )}
              {docker.imageRepository && (
                <Typography>
                  Image:{' '}
                  <Link
                    href={`https://hub.docker.com/r/${docker.imageRepository.replace(
                      'docker.io/',
                      '',
                    )}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {docker.imageRepository}
                  </Link>
                </Typography>
              )}
              <Typography variant="caption" display="block">
                Observed {new Date(docker.observedAt).toLocaleString()}. This is
                a snapshot; refresh before acting on it.
              </Typography>
            </>
          )}
          {docker?.state === 'unallocated' && (
            <Typography>
              No Docker host allocation has been configured for this
              application.
            </Typography>
          )}
          <Button size="small" onClick={loadDocker} disabled={dockerLoading}>
            Refresh Docker status
          </Button>
        </InfoCard>
      )}
      <InfoCard title="GitHub Actions CI/CD">
        <Typography paragraph>
          Read-only workflow history for this application's repository. Select a
          run to inspect its jobs and steps; open GitHub for full logs.
        </Typography>
        {error && <ResponseErrorPanel error={error} />}
        {loading && <Progress />}
        {!loading && result && (
          <>
            <Typography paragraph>
              Repository:{' '}
              <Link
                href={`https://github.com/${result.repository}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {result.repository}
              </Link>{' '}
              · {result.totalCount} runs
            </Typography>
            <Table size="small" aria-label="GitHub Actions workflow runs">
              <TableHead>
                <TableRow>
                  <TableCell>Workflow</TableCell>
                  <TableCell>Result</TableCell>
                  <TableCell>Branch / commit</TableCell>
                  <TableCell>Started</TableCell>
                  <TableCell>Jobs</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {result.runs.map(run => (
                  <TableRow key={run.id}>
                    <TableCell>
                      <Link
                        href={run.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {run.name || `Run ${run.id}`}
                      </Link>
                      <Typography variant="caption" display="block">
                        {run.message}
                      </Typography>
                    </TableCell>
                    <TableCell>{outcome(run.status, run.conclusion)}</TableCell>
                    <TableCell>
                      {run.branch} · {run.sha}
                    </TableCell>
                    <TableCell>
                      {run.createdAt
                        ? new Date(run.createdAt).toLocaleString()
                        : '—'}
                    </TableCell>
                    <TableCell>
                      <Button size="small" onClick={() => selectRun(run.id)}>
                        {selected === run.id ? 'Hide jobs' : 'View jobs'}
                      </Button>
                      <Collapse in={selected === run.id}>
                        {selected === run.id && jobsLoading && <Progress />}
                        {selected === run.id &&
                          jobs?.jobs.map(job => (
                            <div
                              key={job.id}
                              style={{ margin: '12px 0', minWidth: 240 }}
                            >
                              <Link
                                href={job.url}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {job.name}
                              </Link>{' '}
                              — {outcome(job.status, job.conclusion)}
                              {job.steps.map(step => (
                                <Typography
                                  key={step.number}
                                  variant="caption"
                                  display="block"
                                >
                                  {step.number}. {step.name}:{' '}
                                  {outcome(step.status, step.conclusion)}
                                </Typography>
                              ))}
                            </div>
                          ))}
                        {selected === run.id &&
                          jobs &&
                          jobs.totalCount > jobs.jobs.length && (
                            <Typography variant="caption">
                              More jobs are available in GitHub.
                            </Typography>
                          )}
                      </Collapse>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {result.runs.length === 0 && (
              <Typography>No workflow runs yet.</Typography>
            )}
            <Button
              disabled={page <= 1}
              onClick={() => setPage(value => value - 1)}
            >
              Previous
            </Button>
            <Button
              disabled={page * 20 >= result.totalCount}
              onClick={() => setPage(value => value + 1)}
            >
              Next
            </Button>
          </>
        )}
      </InfoCard>
    </Content>
  );
}
