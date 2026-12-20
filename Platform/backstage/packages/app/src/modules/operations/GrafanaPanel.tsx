import { useEffect, useState } from 'react';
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
import { Button, Typography } from '@material-ui/core';

type Dashboard = {
  url: string;
  namespace: string;
  kind?: 'monolithic' | 'microservice';
};

export function GrafanaPanel({ appName }: { appName: string }) {
  const discovery = useApi(discoveryApiRef);
  const client = useApi(fetchApiRef);
  const [dashboard, setDashboard] = useState<Dashboard>();
  const [error, setError] = useState<Error>();
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setDashboard(undefined);
    setError(undefined);
    async function load() {
      try {
        const base = await discovery.getBaseUrl('ai-ops');
        const response = await client.fetch(
          `${base}/projects/${encodeURIComponent(appName)}/grafana`,
        );
        if (!response.ok)
          throw new Error(
            `Could not open this project's Grafana dashboard (${response.status})`,
          );
        const body: Dashboard = await response.json();
        if (active) setDashboard(body);
      } catch (cause) {
        if (active)
          setError(
            cause instanceof Error
              ? cause
              : new Error('Could not load Grafana dashboard'),
          );
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, [appName, client, discovery]);

  return (
    <Content>
      <InfoCard title={`Grafana · ${appName}`}>
        {loading && <Progress />}
        {error && <ResponseErrorPanel error={error} />}
        {dashboard && (
          <>
            <Typography paragraph>
              {dashboard.kind === 'monolithic' ? (
                <>
                  Dashboard for the Docker container of <strong>{appName}</strong>{' '}
                  shows availability, request rate, error ratio and latency.
                </>
              ) : (
                <>
                  Dashboard for namespace <strong>{dashboard.namespace}</strong>{' '}
                  shows Deployment and Pod state, restarts, and recent Pod
                  logs.
                </>
              )}
            </Typography>
            <Button
              variant="outlined"
              color="primary"
              href={dashboard.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open Grafana dashboard
            </Button>
            <Typography variant="body2" style={{ marginTop: 16 }}>
              Sign in to Grafana in the dashboard below if prompted. If your
              browser blocks embedded sign-in, use the button above.
            </Typography>
            <iframe
              title={`Grafana dashboard for ${appName}`}
              src={dashboard.url}
              loading="lazy"
              style={{
                width: '100%',
                height: '75vh',
                minHeight: 600,
                marginTop: 16,
                border: 0,
              }}
            />
          </>
        )}
      </InfoCard>
    </Content>
  );
}
