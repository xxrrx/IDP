import { useCallback, useEffect, useRef, useState } from 'react';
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
  WarningPanel,
} from '@backstage/core-components';
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  InputLabel,
  Link,
  MenuItem,
  Select,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@material-ui/core';

type Listing = {
  service: string;
  version: number;
  updatedAt?: string;
  keys: string[];
};
type RuntimeState = {
  kind: 'monolithic' | 'microservice';
  configured: boolean;
  services: Listing[];
};
type ApplyResult =
  | { kind: 'monolithic'; workflowUrl: string }
  | { kind: 'microservice'; restarted: string[] };

// Mirrors packages/backend/src/runtimeConfig.ts; the server re-validates.
const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const RESERVED = [
  'PORT',
  'METRICS_PORT',
  'APP_VERSION',
  'APP_NAME',
  'SERVICE_NAME',
  'APP_ENVIRONMENT',
];
export const REVEAL_MS = 30_000;

export function runtimeNameError(name: string): string | undefined {
  if (!name) return undefined;
  if (!NAME_PATTERN.test(name))
    return 'Use A-Z, 0-9 and _; start with a letter; max 64';
  if (RESERVED.includes(name) || name.startsWith('PLATFORM_'))
    return `${name} is reserved by the platform`;
  return undefined;
}

export function runtimeValueError(value: string): string | undefined {
  if (/[\n\r\0]/.test(value)) return 'Value must be a single line';
  if (value.length > 2048) return 'Value is longer than 2048 characters';
  return undefined;
}

function Notice({ children, tone = 'info' }: { children: React.ReactNode; tone?: 'info' | 'success' }) {
  return (
    <Box
      role="status"
      style={{
        margin: '16px 0',
        padding: '8px 12px',
        borderLeft: `4px solid ${tone === 'success' ? '#2e7d32' : '#1976d2'}`,
        background: tone === 'success' ? 'rgba(46,125,50,0.08)' : 'rgba(25,118,210,0.08)',
      }}
    >
      <Typography variant="body2">{children}</Typography>
    </Box>
  );
}

class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

type Editing = { key: string; value: string; isNew: boolean };

export function RuntimeConfigPanel({ appName }: { appName: string }) {
  const discovery = useApi(discoveryApiRef);
  const client = useApi(fetchApiRef);
  const [state, setState] = useState<RuntimeState>();
  const [service, setService] = useState<string>();
  const [error, setError] = useState<Error>();
  const [notice, setNotice] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<Editing>();
  const [deleting, setDeleting] = useState<string>();
  const [applied, setApplied] = useState<ApplyResult>();
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const request = useCallback(
    async (path: string, init?: RequestInit) => {
      const base = await discovery.getBaseUrl('ai-ops');
      const response = await client.fetch(
        `${base}/projects/${encodeURIComponent(appName)}/runtime${path}`,
        {
          ...init,
          headers: { 'Content-Type': 'application/json', ...init?.headers },
        },
      );
      const body = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new HttpError(
          body?.error ?? `Request failed (${response.status})`,
          response.status,
        );
      return body;
    },
    [appName, client, discovery],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const body: RuntimeState = await request('');
      setState(body);
      setService(current =>
        current && body.services.some(s => s.service === current)
          ? current
          : body.services[0]?.service,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setLoading(false);
    }
  }, [request]);

  useEffect(() => {
    load();
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, [load]);

  const listing = state?.services.find(s => s.service === service);
  const servicePath = `/${encodeURIComponent(service ?? '')}`;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setNotice(undefined);
    try {
      await action();
    } catch (cause) {
      if (cause instanceof HttpError && cause.status === 409) {
        setNotice('Someone else changed these variables. Reloaded the latest list; please retry.');
        await load();
      } else {
        setNotice(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setBusy(false);
    }
  };

  const reveal = (key: string) =>
    run(async () => {
      const body = await request(`${servicePath}/reveal`, {
        method: 'POST',
        body: JSON.stringify({ key }),
      });
      setRevealed(current => ({ ...current, [key]: body.value }));
      timers.current.push(
        setTimeout(
          () =>
            setRevealed(current => {
              const next = { ...current };
              delete next[key];
              return next;
            }),
          REVEAL_MS,
        ),
      );
    });

  const save = () =>
    run(async () => {
      if (!editing || !listing) return;
      await request(`${servicePath}/vars/${encodeURIComponent(editing.key)}`, {
        method: 'PUT',
        body: JSON.stringify({ value: editing.value, version: listing.version }),
      });
      setEditing(undefined);
      setRevealed({});
      setApplied(undefined);
      setNotice(`Saved ${editing.key}. Click Apply to use it in the running app.`);
      await load();
    });

  const remove = () =>
    run(async () => {
      if (!deleting || !listing) return;
      await request(
        `${servicePath}/vars/${encodeURIComponent(deleting)}?version=${listing.version}`,
        { method: 'DELETE' },
      );
      setDeleting(undefined);
      setRevealed({});
      setApplied(undefined);
      setNotice(`Deleted ${deleting}. Click Apply to use the change in the running app.`);
      await load();
    });

  const apply = () =>
    run(async () => {
      const body: ApplyResult = await request('/apply', {
        method: 'POST',
        body: JSON.stringify(
          state?.kind === 'microservice' && service ? { service } : {},
        ),
      });
      setApplied(body);
    });

  const nameError = editing?.isNew ? runtimeNameError(editing.key) : undefined;
  const valueError = editing ? runtimeValueError(editing.value) : undefined;
  const duplicate =
    editing?.isNew && listing?.keys.includes(editing.key)
      ? `${editing.key} already exists; edit it instead`
      : undefined;

  return (
    <Content>
      <InfoCard title={`Runtime config · ${appName}`}>
        {loading && <Progress />}
        {error && <ResponseErrorPanel error={error} />}
        {state && !state.configured && (
          <WarningPanel
            title="Runtime config is not configured"
            message="Ask a platform operator to enable runtime variables on this platform."
          />
        )}
        {state?.configured && (
          <>
            <Typography paragraph>
              Environment variables for this{' '}
              {state.kind === 'monolithic' ? 'application' : 'service'} are
              stored in Vault. Values are hidden; Reveal shows one for{' '}
              {REVEAL_MS / 1000} seconds and is recorded in the audit log.
            </Typography>
            {state.kind === 'microservice' && (
              <FormControl style={{ minWidth: 220, marginBottom: 16 }}>
                <InputLabel id="runtime-service-label">Service</InputLabel>
                <Select
                  labelId="runtime-service-label"
                  value={service ?? ''}
                  onChange={event => {
                    setService(String(event.target.value));
                    setRevealed({});
                    setApplied(undefined);
                  }}
                >
                  {state.services.map(s => (
                    <MenuItem key={s.service} value={s.service}>
                      {s.service}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            )}
            {notice && (
              <Notice>{notice}</Notice>
            )}
            {listing && (
              <>
                <Table size="small" aria-label="Runtime variables">
                  <TableHead>
                    <TableRow>
                      <TableCell>Name</TableCell>
                      <TableCell>Value</TableCell>
                      <TableCell align="right">Actions</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {listing.keys.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={3}>No variables yet.</TableCell>
                      </TableRow>
                    )}
                    {listing.keys.map(key => (
                      <TableRow key={key}>
                        <TableCell>
                          <code>{key}</code>
                        </TableCell>
                        <TableCell>
                          {key in revealed ? (
                            <code data-testid={`value-${key}`}>{revealed[key]}</code>
                          ) : (
                            '••••••••'
                          )}
                        </TableCell>
                        <TableCell align="right">
                          <Button size="small" disabled={busy} onClick={() => reveal(key)}>
                            Reveal
                          </Button>
                          <Button
                            size="small"
                            disabled={busy}
                            onClick={() => setEditing({ key, value: '', isNew: false })}
                          >
                            Edit
                          </Button>
                          <Button size="small" disabled={busy} onClick={() => setDeleting(key)}>
                            Delete
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                <Typography variant="caption" display="block" style={{ marginTop: 8 }}>
                  Version {listing.version}
                  {listing.updatedAt
                    ? ` · updated ${new Date(listing.updatedAt).toLocaleString()}`
                    : ''}
                </Typography>
                <Box display="flex" style={{ gap: 8, marginTop: 16 }}>
                  <Button
                    variant="outlined"
                    color="primary"
                    disabled={busy}
                    onClick={() => setEditing({ key: '', value: '', isNew: true })}
                  >
                    Add variable
                  </Button>
                  <Button variant="contained" color="primary" disabled={busy} onClick={apply}>
                    Apply
                  </Button>
                </Box>
                <Typography variant="body2" style={{ marginTop: 8 }}>
                  {state.kind === 'monolithic'
                    ? 'Apply re-runs the CI workflow on main; the deployment recreates the container with the current variables.'
                    : 'Apply syncs the variables and restarts this service\'s pods.'}
                </Typography>
                {busy && <Progress />}
                {applied?.kind === 'monolithic' && (
                  <Notice tone="success">
                    CI workflow started.{' '}
                    <Link href={applied.workflowUrl} target="_blank" rel="noopener noreferrer">
                      Follow the run
                    </Link>
                  </Notice>
                )}
                {applied?.kind === 'microservice' && (
                  <Notice tone="success">
                    Restarted: {applied.restarted.join(', ')}
                  </Notice>
                )}
              </>
            )}
          </>
        )}
      </InfoCard>

      <Dialog open={!!editing} onClose={() => setEditing(undefined)} fullWidth>
        <DialogTitle>{editing?.isNew ? 'Add variable' : `Edit ${editing?.key}`}</DialogTitle>
        <DialogContent>
          {editing?.isNew && (
            <TextField
              id="runtime-variable-name"
              label="Name"
              fullWidth
              margin="dense"
              value={editing.key}
              onChange={event =>
                setEditing({ ...editing, key: event.target.value.toUpperCase() })
              }
              error={!!nameError || !!duplicate}
              helperText={nameError ?? duplicate ?? 'For example LOG_LEVEL or DB_PASSWORD'}
            />
          )}
          <TextField
            id="runtime-variable-value"
            label="Value"
            fullWidth
            margin="dense"
            type="password"
            autoComplete="new-password"
            value={editing?.value ?? ''}
            onChange={event =>
              editing && setEditing({ ...editing, value: event.target.value })
            }
            error={!!valueError}
            helperText={valueError ?? 'Single line, up to 2048 characters'}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditing(undefined)}>Cancel</Button>
          <Button
            color="primary"
            disabled={busy || !editing?.key || !!nameError || !!valueError || !!duplicate}
            onClick={save}
          >
            Save
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={!!deleting} onClose={() => setDeleting(undefined)}>
        <DialogTitle>Delete {deleting}?</DialogTitle>
        <DialogContent>
          <Typography>
            The running app keeps the old value until you click Apply.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleting(undefined)}>Cancel</Button>
          <Button color="secondary" disabled={busy} onClick={remove}>
            Delete
          </Button>
        </DialogActions>
      </Dialog>
    </Content>
  );
}
