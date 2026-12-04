import { useEffect, useState } from 'react';
import {
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/core-plugin-api';
import {
  Content,
  InfoCard,
  Page,
  Header,
  Progress,
  ResponseErrorPanel,
} from '@backstage/core-components';
import {
  Button,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Typography,
} from '@material-ui/core';
import { LiveWorkloadPanel } from './LiveWorkloadPanel';

type Project = { appName: string; services: string[]; environment: string };
type Report = {
  id: string;
  generatedAt: string;
  model: string | null;
  durationMs: number;
  missingData: string[];
  observations: {
    id: string;
    source: string;
    query: string;
    timestamp: string;
    state: string;
    value?: number;
    unit?: string;
    samples?: string[];
    truncated?: boolean;
  }[];
  hypotheses: {
    cause: string;
    evidenceIds: string[];
    uncertainty: string;
    recommendedChecks: string[];
  }[];
};
export function OperationsPanel({
  appName,
  isMonolithic = false,
}: {
  appName?: string;
  isMonolithic?: boolean;
}) {
  const discovery = useApi(discoveryApiRef);
  const client = useApi(fetchApiRef);
  const [projects, setProjects] = useState<Project[]>([]);
  const [app, setApp] = useState(appName ?? '');
  const [service, setService] = useState('');
  const [minutes, setMinutes] = useState(15);
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error>();
  const selected = projects.find(project => project.appName === app);
  useEffect(() => {
    let mounted = true;
    async function load() {
      try {
        const base = await discovery.getBaseUrl('ai-ops');
        const response = await client.fetch(`${base}/projects`);
        if (!response.ok) throw new Error('Unable to load authorized projects');
        const body = await response.json();
        if (mounted) {
          setProjects(body.projects);
          setApp(appName ?? body.projects[0]?.appName ?? '');
        }
      } catch (e) {
        if (mounted)
          setError(
            e instanceof Error ? e : new Error('Unable to load projects'),
          );
      } finally {
        if (mounted) setLoading(false);
      }
    }
    load();
    return () => {
      mounted = false;
    };
  }, [discovery, client, appName]);
  useEffect(() => {
    setService(selected?.services[0] ?? '');
    setReport(undefined);
  }, [selected]);
  async function analyze() {
    if (!selected) return;
    setBusy(true);
    setError(undefined);
    setReport(undefined);
    try {
      const base = await discovery.getBaseUrl('ai-ops');
      const end = new Date();
      const response = await client.fetch(
        `${base}/projects/${encodeURIComponent(app)}/analyze`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            service,
            environment: selected.environment,
            start: new Date(end.getTime() - minutes * 60_000).toISOString(),
            end: end.toISOString(),
          }),
        },
      );
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? 'Analysis failed');
      setReport(body);
    } catch (e) {
      setError(e instanceof Error ? e : new Error('Analysis failed'));
    } finally {
      setBusy(false);
    }
  }
  async function removeReport() {
    if (!report) return;
    try {
      const base = await discovery.getBaseUrl('ai-ops');
      const response = await client.fetch(
        `${base}/reports/${encodeURIComponent(report.id)}`,
        { method: 'DELETE' },
      );
      if (!response.ok) throw new Error('Unable to delete report');
      setReport(undefined);
    } catch (e) {
      setError(e instanceof Error ? e : new Error('Unable to delete report'));
    }
  }
  if (loading) return <Progress />;
  return (
    <Content>
      <InfoCard title="Application monitoring">
        <Typography paragraph>
          Select a service to see live Kubernetes workload status and recent pod
          logs below. Analyze is a separate telemetry report; metrics and log
          history appear there only after their collectors are configured.
        </Typography>
        {!projects.length && (
          <Typography>
            No projects with verified creator access are available.
          </Typography>
        )}
        {projects.length > 0 && (
          <div
            style={{
              display: 'flex',
              gap: 20,
              flexWrap: 'wrap',
              alignItems: 'center',
            }}
          >
            <FormControl style={{ minWidth: 180 }}>
              <InputLabel id="ops-app-label">Application</InputLabel>
              <Select
                labelId="ops-app-label"
                value={app}
                disabled={busy || Boolean(appName)}
                onChange={e => setApp(String(e.target.value))}
              >
                {projects.map(p => (
                  <MenuItem key={p.appName} value={p.appName}>
                    {p.appName}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <FormControl style={{ minWidth: 140 }}>
              <InputLabel id="ops-service-label">Service</InputLabel>
              <Select
                labelId="ops-service-label"
                value={service}
                disabled={busy}
                onChange={e => {
                  setService(String(e.target.value));
                  setReport(undefined);
                }}
              >
                {selected?.services.map(s => (
                  <MenuItem key={s} value={s}>
                    {s}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <FormControl style={{ minWidth: 140 }}>
              <InputLabel id="ops-window-label">Time window</InputLabel>
              <Select
                labelId="ops-window-label"
                value={minutes}
                disabled={busy}
                onChange={e => {
                  setMinutes(Number(e.target.value));
                  setReport(undefined);
                }}
              >
                {[5, 15, 30, 60].map(m => (
                  <MenuItem key={m} value={m}>
                    Last {m} minutes
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <Typography>{selected?.environment}</Typography>
            <Button
              variant="contained"
              color="primary"
              disabled={busy || !service}
              onClick={analyze}
            >
              {busy ? 'Analyzing…' : 'Analyze'}
            </Button>
          </div>
        )}
      </InfoCard>
      {selected && service && isMonolithic && (
        <InfoCard title="Live workload">
          <Typography>
            This Monolithic application runs as a Docker container, not on
            Kubernetes. See the Docker deployment card on the CI/CD tab.
          </Typography>
        </InfoCard>
      )}
      {selected && service && !isMonolithic && (
        <LiveWorkloadPanel key={`${app}:${service}`} appName={app} service={service} />
      )}
      {busy && <Progress />}
      {error && <ResponseErrorPanel error={error} />}
      {report && (
        <div aria-live="polite">
          <InfoCard title="Observed evidence">
            <Typography paragraph>
              Generated {new Date(report.generatedAt).toLocaleString()} ·{' '}
              {report.model ?? 'No model call: no usable telemetry'} ·{' '}
              {report.durationMs} ms
            </Typography>
            {report.observations.map(e => (
              <div
                key={e.id}
                id={`evidence-${e.id}`}
                style={{ marginBottom: 16 }}
              >
                <Typography>
                  <strong>{e.id}</strong>: {e.state}
                  {e.value !== undefined ? ` — ${e.value} ${e.unit ?? ''}` : ''}
                </Typography>
                <Typography variant="caption">
                  {e.source} · {new Date(e.timestamp).toLocaleString()}
                  {e.truncated ? ' · sample limit reached' : ''}
                </Typography>
                <pre
                  style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                >
                  {e.query}
                </pre>
                {e.samples?.map((line, index) => (
                  <pre
                    key={index}
                    style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                  >
                    {line}
                  </pre>
                ))}
              </div>
            ))}
          </InfoCard>
          <InfoCard title="Possible causes and checks">
            {!report.hypotheses.length && (
              <Typography>
                No supported cause identified from the available evidence.
              </Typography>
            )}
            {report.hypotheses.map((h, index) => (
              <div key={index} style={{ marginBottom: 16 }}>
                <Typography variant="h6">{h.cause}</Typography>
                <Typography>
                  Evidence:{' '}
                  {h.evidenceIds.map((id, i) => (
                    <span key={id}>
                      {i ? ', ' : ''}
                      <a href={`#evidence-${id}`}>{id}</a>
                    </span>
                  ))}
                </Typography>
                <Typography>{h.uncertainty}</Typography>
                <ul>
                  {h.recommendedChecks.map((check, i) => (
                    <li key={i}>{check}</li>
                  ))}
                </ul>
              </div>
            ))}
            <Typography variant="h6">Missing or incomplete evidence</Typography>
            <ul>
              {report.missingData.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
            <Typography paragraph>
              Saved reports expire after 24 hours.
            </Typography>
            <Button onClick={removeReport}>Delete saved report</Button>
          </InfoCard>
        </div>
      )}
    </Content>
  );
}
export function OperationsPage() {
  return (
    <Page themeId="tool">
      <Header
        title="Operations"
        subtitle="Application evidence and incident analysis"
      />
      <OperationsPanel />
    </Page>
  );
}
