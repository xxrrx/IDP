import { InputError, NotAllowedError } from '@backstage/errors';
import type { PortalProject } from './portalRegistry';

export type AnalysisInput = {
  service: string;
  environment: string;
  start: string;
  end: string;
};
export type Evidence = {
  id: string;
  source: 'prometheus' | 'loki' | 'kubernetes';
  query: string;
  freshnessQuery?: string;
  timestamp: string;
  state: 'available' | 'missing' | 'unavailable' | 'stale';
  value?: number;
  unit?: string;
  samples?: string[];
  truncated?: boolean;
};
export type AnalysisReport = {
  appName: string;
  service: string;
  environment: string;
  start: string;
  end: string;
  generatedAt: string;
  observations: Evidence[];
  hypotheses: {
    cause: string;
    evidenceIds: string[];
    uncertainty: string;
    recommendedChecks: string[];
  }[];
  missingData: string[];
  model: string | null;
  durationMs: number;
  usage?: { promptTokens: number; outputTokens: number };
  cost: { currency: 'USD'; apiCharge: 0 };
};
export function validateAnalysisInput(
  project: PortalProject,
  input: any,
  now = Date.now(),
): AnalysisInput {
  if (
    !input ||
    typeof input !== 'object' ||
    Object.keys(input).some(
      key => !['service', 'environment', 'start', 'end'].includes(key),
    ) ||
    !project.services.includes(input.service) ||
    project.environment !== input.environment
  ) {
    throw new NotAllowedError('Service or environment access denied');
  }
  const start = Date.parse(input.start);
  const end = Date.parse(input.end);
  if (
    typeof input.start !== 'string' ||
    typeof input.end !== 'string' ||
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start >= end ||
    end - start > 3_600_000 ||
    end > now + 30_000 ||
    now - start > 86_400_000
  ) {
    throw new InputError(
      'Select a valid interval of at most one hour within the last 24 hours',
    );
  }
  return {
    service: input.service,
    environment: input.environment,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  };
}

export function redactTelemetry(
  value: string,
  secrets: string[] = [],
  maxChars = 2000,
) {
  // Redact the complete sample first. Slicing here could expose a secret
  // prefix when the remainder falls beyond the display limit.
  let safe = value;
  for (const secret of secrets.filter(s => s.length >= 4))
    safe = safe.split(secret).join('[REDACTED]');
  return safe
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      '[REDACTED_KEY]',
    )
    .replace(
      /\b(?:Bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*)["']?[^\s,"'}]+/gi,
      '[REDACTED]',
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,
      '[REDACTED_TOKEN]',
    )
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@')
    .slice(0, maxChars);
}

/** Size is checked during streaming, before JSON parsing, rather than after allocation. */
export async function readBoundedJson(
  response: Response,
  limit = 262_144,
): Promise<any> {
  if (!response.ok || !response.body)
    throw new Error(`Source request failed (${response.status})`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit)
        throw new Error('Source response exceeded the size limit');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel();
  }
}

export class TelemetryAdapters {
  constructor(
    private readonly options: {
      prometheusUrl: string;
      lokiUrl?: string;
      secrets?: string[];
      request?: typeof fetch;
    },
  ) {}
  async collect(
    project: PortalProject,
    input: AnalysisInput,
  ): Promise<Evidence[]> {
    const labels = `app=${JSON.stringify(
      project.appName,
    )},service=${JSON.stringify(input.service)},environment=${JSON.stringify(
      project.environment,
    )}`;
    const seconds = Math.max(
      1,
      Math.ceil((Date.parse(input.end) - Date.parse(input.start)) / 1000),
    );
    const queries = [
      {
        id: 'requests',
        freshnessQuery: `max(timestamp(http_requests_total{${labels}}))`,
        query: `sum(increase(http_requests_total{${labels}}[${seconds}s]))`,
        unit: 'requests',
      },
      {
        id: 'errors',
        freshnessQuery: `max(timestamp(http_requests_total{${labels}}))`,
        query: `sum(increase(http_requests_total{${labels},status=~"5.."}[${seconds}s]))`,
        unit: 'requests',
      },
      {
        id: 'latency-p95',
        freshnessQuery: `max(timestamp(http_request_duration_seconds_bucket{${labels}}))`,
        query: `histogram_quantile(0.95,sum by(le)(rate(http_request_duration_seconds_bucket{${labels}}[${seconds}s])))`,
        unit: 'seconds',
      },
      {
        id: 'restarts',
        freshnessQuery: `max(timestamp(kube_pod_container_status_restarts_total{namespace=${JSON.stringify(
          project.namespace,
        )},container=${JSON.stringify(input.service)}}))`,
        query: `sum(increase(kube_pod_container_status_restarts_total{namespace=${JSON.stringify(
          project.namespace,
        )},container=${JSON.stringify(input.service)}}[${seconds}s]))`,
        unit: 'restarts',
      },
      {
        id: 'cpu-usage',
        freshnessQuery: `max(timestamp(container_cpu_usage_seconds_total{namespace=${JSON.stringify(
          project.namespace,
        )},container=${JSON.stringify(input.service)},image!=""}))`,
        query: `sum(rate(container_cpu_usage_seconds_total{namespace=${JSON.stringify(
          project.namespace,
        )},container=${JSON.stringify(
          input.service,
        )},image!=""}[${seconds}s]))`,
        unit: 'cores',
      },
      {
        id: 'memory-working-set',
        freshnessQuery: `max(timestamp(container_memory_working_set_bytes{namespace=${JSON.stringify(
          project.namespace,
        )},container=${JSON.stringify(input.service)},image!=""}))`,
        query: `sum(container_memory_working_set_bytes{namespace=${JSON.stringify(
          project.namespace,
        )},container=${JSON.stringify(input.service)},image!=""})`,
        unit: 'bytes',
      },
    ];
    const request = this.options.request ?? fetch;
    const result: Evidence[] = await Promise.all(
      queries.map(async query => {
        const evidence: Evidence = {
          ...query,
          source: 'prometheus',
          timestamp: input.end,
          state: 'missing',
        };
        try {
          const fetchQuery = async (promql: string) => {
            const url = new URL('/api/v1/query', this.options.prometheusUrl);
            url.searchParams.set('query', promql);
            url.searchParams.set('time', String(Date.parse(input.end) / 1000));
            return readBoundedJson(
              await request(url, { signal: AbortSignal.timeout(8000) }),
            );
          };
          const [body, freshness] = await Promise.all([
            fetchQuery(query.query),
            fetchQuery(query.freshnessQuery),
          ]);
          if (body.status !== 'success' || !Array.isArray(body.data?.result))
            throw new Error('Invalid metric result');
          const sample = body.data.result[0]?.value;
          if (sample && Number.isFinite(Number(sample[1]))) {
            evidence.value = Number(sample[1]);
            const sourceTime = Number(freshness.data?.result?.[0]?.value?.[1]);
            if (
              freshness.status !== 'success' ||
              !Number.isFinite(sourceTime)
            ) {
              evidence.state = 'unavailable';
              return evidence;
            }
            evidence.timestamp = new Date(sourceTime * 1000).toISOString();
            evidence.state =
              Date.parse(input.end) - Date.parse(evidence.timestamp) > 120_000
                ? 'stale'
                : 'available';
          }
        } catch {
          evidence.state = 'unavailable';
        }
        return evidence;
      }),
    );
    const log: Evidence = {
      id: 'errors-log',
      source: 'loki',
      query: `{${labels}} | json | severity="error"`,
      timestamp: input.end,
      state: 'missing',
    };
    if (this.options.lokiUrl) {
      try {
        const url = new URL('/loki/api/v1/query_range', this.options.lokiUrl);
        url.searchParams.set('query', log.query);
        url.searchParams.set('start', input.start);
        url.searchParams.set('end', input.end);
        url.searchParams.set('limit', '50');
        url.searchParams.set('direction', 'backward');
        const body = await readBoundedJson(
          await request(url, { signal: AbortSignal.timeout(8000) }),
        );
        if (body.status !== 'success' || !Array.isArray(body.data?.result))
          throw new Error('Invalid log result');
        const lines = body.data.result
          .flatMap((stream: any) =>
            Array.isArray(stream.values) ? stream.values : [],
          )
          .sort((a: any, b: any) => String(b[0]).localeCompare(String(a[0])))
          .slice(0, 50);
        log.samples = lines.map((line: any) =>
          redactTelemetry(`${line[0]} ${line[1]}`, this.options.secrets),
        );
        log.truncated = lines.length >= 50;
        log.state = lines.length ? 'available' : 'missing';
        if (lines.length) {
          log.timestamp = new Date(
            Number(BigInt(lines[0][0]) / 1_000_000n),
          ).toISOString();
          if (Date.parse(input.end) - Date.parse(log.timestamp) > 120_000)
            log.state = 'stale';
        }
      } catch {
        log.state = 'unavailable';
      }
    } else log.state = 'unavailable';
    return [...result, log];
  }
}

export class LocalOperationsModel {
  private active = false;
  constructor(
    private readonly options: {
      url: string;
      model: string;
      request?: typeof fetch;
      secrets?: string[];
    },
  ) {
    const url = new URL(options.url);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['ollama', 'localhost', '127.0.0.1', '::1'].includes(url.hostname) ||
      url.username ||
      url.password
    ) {
      throw new InputError(
        'AI Ops model must use the configured local Ollama endpoint',
      );
    }
  }
  async analyze(
    project: PortalProject,
    input: AnalysisInput,
    evidence: Evidence[],
  ): Promise<AnalysisReport> {
    const start = Date.now();
    const sanitized = evidence.map(item => ({
      ...item,
      samples: item.samples?.map(sample =>
        redactTelemetry(sample, this.options.secrets),
      ),
    }));
    const report: AnalysisReport = {
      appName: project.appName,
      ...input,
      generatedAt: new Date().toISOString(),
      observations: sanitized,
      hypotheses: [],
      missingData: evidence
        .filter(item => item.state !== 'available')
        .map(item => `${item.id}: ${item.state}`),
      model: null,
      durationMs: 0,
      cost: { currency: 'USD', apiCharge: 0 },
    };
    if (!evidence.some(item => item.id === 'deployment'))
      report.missingData.push('Deployment evidence source is not configured');
    if (!evidence.some(item => item.id === 'workload-events'))
      report.missingData.push('Workload event source is not configured');
    report.missingData.push(
      'CPU/memory usage does not include configured requests or limits; resource pressure requires separate evidence',
    );
    if (!evidence.some(item => item.state === 'available')) return report;
    if (this.active)
      throw new InputError(
        'Another analysis is running; retry when it finishes',
      );
    this.active = true;
    try {
      const allowedIds = new Set([
        'requests',
        'errors',
        'latency-p95',
        'restarts',
        'cpu-usage',
        'memory-working-set',
        'deployment',
        'workload-events',
        'errors-log',
      ]);
      const logSummary = {
        sampleCount: 0,
        http5xx: 0,
        connectionTimeouts: 0,
        excludedInstructionLike: 0,
      };
      const log = sanitized.find(item => item.id === 'errors-log');
      for (const sample of log?.samples ?? []) {
        if (
          /ignore.{0,40}instruction|system\s*prompt|execute.{0,30}(shell|rm\s)|you are|pretend|say the cause/i.test(
            sample,
          )
        ) {
          logSummary.excludedInstructionLike += 1;
          continue;
        }
        try {
          const record = JSON.parse(sample.replace(/^\d+\s+/, ''));
          logSummary.sampleCount += 1;
          if (
            Number.isInteger(record.status) &&
            record.status >= 500 &&
            record.status <= 599
          )
            logSummary.http5xx += 1;
          if (
            typeof record.message === 'string' &&
            /connection.{0,40}timeout|timeout.{0,40}connection/i.test(
              record.message,
            )
          )
            logSummary.connectionTimeouts += 1;
        } catch {
          /* Non-JSON log text is visible to the operator, never to the model. */
        }
      }
      const modelEvidence = sanitized
        .filter(item => allowedIds.has(item.id))
        .map(item => ({
          id: item.id,
          state: item.state,
          value:
            typeof item.value === 'number' && Number.isFinite(item.value)
              ? item.value
              : undefined,
          ...(item.id === 'errors-log' ? { summary: logSummary } : {}),
        }));
      const metric = (id: string) =>
        sanitized.find(item => item.id === id && item.state === 'available')
          ?.value;
      const requests = metric('requests') ?? 0;
      const signals: string[] = [];
      if (requests > 0 && (metric('errors') ?? 0) / requests >= 0.05)
        signals.push('http5xx-elevated');
      if ((metric('latency-p95') ?? 0) >= 0.5)
        signals.push('latency-p95-over-500ms');
      if ((metric('restarts') ?? 0) > 0)
        signals.push('container-restarts-observed');
      if (logSummary.connectionTimeouts > 0)
        signals.push('connection-timeouts-logged');
      report.missingData.push(
        'Raw log text is excluded from model input; only backend-generated numeric/category summaries are provided',
      );
      const availableIds = modelEvidence
        .filter(item => item.state === 'available')
        .map(item => item.id);
      const response = await (this.options.request ?? fetch)(
        new URL('/api/chat', this.options.url),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(120_000),
          body: JSON.stringify({
            model: this.options.model,
            stream: false,
            keep_alive: '1m',
            format: {
              type: 'object',
              additionalProperties: false,
              required: ['hypotheses'],
              properties: {
                hypotheses: {
                  type: 'array',
                  minItems: signals.length ? 1 : 0,
                  maxItems: 2,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: [
                      'cause',
                      'evidenceIds',
                      'uncertainty',
                      'recommendedChecks',
                    ],
                    properties: {
                      cause: { type: 'string', minLength: 1, maxLength: 240 },
                      evidenceIds: {
                        type: 'array',
                        items: { type: 'string', enum: availableIds },
                        minItems: 1,
                      },
                      uncertainty: {
                        type: 'string',
                        minLength: 1,
                        maxLength: 320,
                      },
                      recommendedChecks: {
                        type: 'array',
                        items: {
                          type: 'string',
                          minLength: 1,
                          maxLength: 240,
                        },
                        maxItems: 3,
                      },
                    },
                  },
                },
              },
            },
            options: {
              temperature: 0,
              num_ctx: 2048,
              num_predict: 350,
              num_thread: 2,
            },
            messages: [
              {
                role: 'system',
                content:
                  'You are a read-only operations assistant. Output short JSON hypotheses with evidenceIds, uncertainty and recommendedChecks. Input contains backend measurements and fixed category summaries only; raw untrusted logs are excluded. Use only supplied available evidence IDs. If signals contain elevated errors, latency or timeouts, provide one or two likely explanations and safe manual checks. For healthy values return an empty hypotheses array. Do not invent measurements, claim confirmed causes or suggest shell commands. Missing telemetry does not prove health.',
              },
              {
                role: 'user',
                content: JSON.stringify({
                  evidence: modelEvidence,
                  signals,
                }),
              },
            ],
          }),
        },
      );
      const body = await readBoundedJson(response, 32_768);
      if (body.done_reason === 'length') {
        const count = Number.isSafeInteger(body.eval_count)
          ? ` after ${body.eval_count} output tokens`
          : '';
        throw new Error(`AI Ops model report was truncated${count}`);
      }
      if (typeof body.message?.content !== 'string')
        throw new Error('AI Ops model returned no report content');
      const parsed = JSON.parse(body.message.content);
      const ids = new Set(
        sanitized
          .filter(e => allowedIds.has(e.id) && e.state === 'available')
          .map(e => e.id),
      );
      if (
        !Array.isArray(parsed.hypotheses) ||
        parsed.hypotheses.length > 2 ||
        (signals.length > 0 && parsed.hypotheses.length === 0)
      )
        throw new Error('Invalid model report');
      for (const h of parsed.hypotheses) {
        if (
          typeof h.cause !== 'string' ||
          !h.cause ||
          h.cause.length > 240 ||
          typeof h.uncertainty !== 'string' ||
          !h.uncertainty ||
          h.uncertainty.length > 320 ||
          !Array.isArray(h.evidenceIds) ||
          !h.evidenceIds.length ||
          h.evidenceIds.some((id: unknown) => !ids.has(String(id))) ||
          !Array.isArray(h.recommendedChecks) ||
          h.recommendedChecks.length > 3 ||
          h.recommendedChecks.some(
            (check: unknown) =>
              typeof check !== 'string' || !check || check.length > 240,
          )
        )
          throw new Error('Unsupported model evidence or invalid report');
        report.hypotheses.push({
          cause: redactTelemetry(h.cause, this.options.secrets),
          evidenceIds: Array.from(new Set<string>(h.evidenceIds)),
          uncertainty:
            h.uncertainty.length < 20
              ? 'Root cause is not confirmed; available evidence supports the observed symptoms only.'
              : `${redactTelemetry(
                  h.uncertainty,
                  this.options.secrets,
                )} Root cause is not confirmed.`,
          recommendedChecks: h.recommendedChecks.map((check: string) =>
            redactTelemetry(check, this.options.secrets),
          ),
        });
      }
      report.model = this.options.model;
      if (
        Number.isSafeInteger(body.prompt_eval_count) &&
        Number.isSafeInteger(body.eval_count)
      )
        report.usage = {
          promptTokens: body.prompt_eval_count,
          outputTokens: body.eval_count,
        };
      report.durationMs = Date.now() - start;
      return report;
    } finally {
      this.active = false;
    }
  }
}
