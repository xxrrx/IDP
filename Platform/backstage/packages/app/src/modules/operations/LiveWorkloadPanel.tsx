import { useEffect, useState } from 'react';
import {
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/core-plugin-api';
import { InfoCard, Progress } from '@backstage/core-components';
import { Box, Button, Typography } from '@material-ui/core';

type Overview = {
  observedAt: string;
  namespace: string;
  deployments: {
    name: string;
    desired: number;
    ready: number;
    available: number;
    image: string;
    generation: number;
    observedGeneration: number;
    createdAt: string;
    updatedAt: string;
  }[];
  pods: {
    name: string;
    phase: string;
    reason: string;
    createdAt: string;
    startedAt: string;
    containers: {
      name: string;
      ready: boolean;
      restarts: number;
      image: string;
      imageId: string;
    }[];
  }[];
};

export function LiveWorkloadPanel({
  appName,
  service,
}: {
  appName: string;
  service: string;
}) {
  const discovery = useApi(discoveryApiRef);
  const client = useApi(fetchApiRef);
  const [overview, setOverview] = useState<Overview>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [logs, setLogs] = useState<{ pod: string; lines: string }>();
  const [logError, setLogError] = useState('');
  const [logLoading, setLogLoading] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setLogs(undefined);
    async function load() {
      try {
        const base = await discovery.getBaseUrl('ai-ops');
        const response = await client.fetch(
          `${base}/projects/${encodeURIComponent(
            appName,
          )}/workload?service=${encodeURIComponent(service)}`,
        );
        if (!response.ok) throw new Error('Workload request failed');
        const body = await response.json();
        if (active) setOverview(body);
      } catch {
        if (active)
          setError(
            'Live workload status is unavailable. Check Backstage Kubernetes observer access and retry.',
          );
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, [appName, service, refresh, discovery, client]);

  async function showLogs(pod: string) {
    setLogLoading(true);
    setLogError('');
    setLogs(undefined);
    try {
      const base = await discovery.getBaseUrl('ai-ops');
      const response = await client.fetch(
        `${base}/projects/${encodeURIComponent(
          appName,
        )}/pods/${encodeURIComponent(pod)}/logs?service=${encodeURIComponent(
          service,
        )}`,
      );
      if (!response.ok) throw new Error('Log request failed');
      setLogs(await response.json());
    } catch {
      setLogError(
        'Pod logs are unavailable. Check the pod and observer access, then retry.',
      );
    } finally {
      setLogLoading(false);
    }
  }

  return (
    <InfoCard title={`Live workload · ${appName}/${service}`}>
      <Box
        display="flex"
        justifyContent="space-between"
        alignItems="center"
        mb={2}
      >
        <Typography variant="body2">
          {overview
            ? `${overview.namespace} · observed ${new Date(
                overview.observedAt,
              ).toLocaleString()}`
            : 'Kubernetes status'}
        </Typography>
        <Button
          size="small"
          onClick={() => setRefresh(value => value + 1)}
          disabled={loading}
        >
          Refresh
        </Button>
      </Box>
      {loading && <Progress />}
      {error && (
        <Typography role="alert" color="error">
          {error}
        </Typography>
      )}
      {overview && !loading && (
        <>
          <Typography variant="h6">Deployments</Typography>
          {overview.deployments.length === 0 && (
            <Typography>No Deployment found for this service.</Typography>
          )}
          {overview.deployments.map(item => (
            <Box key={item.name} mb={1}>
              <Typography>
                {item.name}: {item.ready}/{item.desired} ready, {item.available}{' '}
                available
              </Typography>
              <Typography variant="body2" style={{ overflowWrap: 'anywhere' }}>
                Image: {item.image || 'unknown'} · generation{' '}
                {item.observedGeneration}/{item.generation}
                {item.updatedAt
                  ? ` · latest condition ${new Date(
                      item.updatedAt,
                    ).toLocaleString()}`
                  : ''}
              </Typography>
            </Box>
          ))}
          <Box mt={2}>
            <Typography variant="h6">Pods</Typography>
          </Box>
          {overview.pods.length === 0 && (
            <Typography>No Pods found for this service.</Typography>
          )}
          {overview.pods.map(pod => (
            <Box key={pod.name} my={1}>
              <Typography>
                {pod.name}: {pod.phase}
                {pod.reason ? ` (${pod.reason})` : ''} ·{' '}
                {pod.containers
                  .map(
                    container =>
                      `${container.name} ${
                        container.ready ? 'ready' : 'not ready'
                      }, ${container.restarts} restarts`,
                  )
                  .join('; ')}
              </Typography>
              <Typography variant="body2" style={{ overflowWrap: 'anywhere' }}>
                {pod.startedAt
                  ? `Started ${new Date(pod.startedAt).toLocaleString()} · `
                  : ''}
                {pod.containers
                  .map(
                    container =>
                      `${container.name} image ${
                        container.image || 'unknown'
                      } · image ID ${container.imageId || 'unknown'}`,
                  )
                  .join('; ')}
              </Typography>
              <Button
                size="small"
                onClick={() => showLogs(pod.name)}
                disabled={logLoading}
              >
                View recent logs
              </Button>
            </Box>
          ))}
        </>
      )}
      {logLoading && <Progress />}
      {logError && (
        <Typography role="alert" color="error">
          {logError}
        </Typography>
      )}
      {logs && (
        <Box mt={2}>
          <Typography variant="h6">Recent logs · {logs.pod}</Typography>
          <Typography variant="caption">
            Last 100 lines, limited and redacted by the backend.
          </Typography>
          <pre
            style={{
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              maxHeight: 400,
              overflow: 'auto',
            }}
          >
            {logs.lines || 'No log lines returned.'}
          </pre>
        </Box>
      )}
    </InfoCard>
  );
}
