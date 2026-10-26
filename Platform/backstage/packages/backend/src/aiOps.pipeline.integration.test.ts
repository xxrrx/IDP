import { LocalOperationsModel, TelemetryAdapters } from './aiOps';
import type { PortalProject } from './portalRegistry';

const prometheusUrl = process.env.AI_OPS_PROMETHEUS_TEST_URL;
const pipelineCase = process.env.AI_OPS_PIPELINE_CASE;
const integration = prometheusUrl && pipelineCase ? describe : describe.skip;

integration('AI Ops telemetry-to-report pipeline', () => {
  it(`builds a bounded ${pipelineCase} report from real Prometheus evidence`, async () => {
    const incident = ['error', 'latency', 'recovery'].includes(pipelineCase!);
    const appName = incident ? 'incident-fixture' : 'fixture-app';
    const service = pipelineCase === 'missing' ? 'missing' : 'api';
    const end = new Date();
    // Leave enough room for the Jest process startup after the six-second
    // direct-query checkpoint in the incident fixture.
    const start = new Date(end.getTime() - (incident ? 15_000 : 30_000));
    const project = {
      appName,
      namespace: `demo-${appName}`,
      environment: 'development',
      services: [service],
    } as PortalProject;
    const input = {
      service,
      environment: 'development',
      start: start.toISOString(),
      end: end.toISOString(),
    };
    const evidence = await new TelemetryAdapters({ prometheusUrl: prometheusUrl! }).collect(
      project,
      input,
    );

    let modelInput = '';
    const request = jest.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      modelInput = body.messages[1].content;
      const signals = JSON.parse(modelInput).signals as string[];
      const evidenceId =
        pipelineCase === 'error'
          ? 'errors'
          : pipelineCase === 'latency'
            ? 'latency-p95'
            : undefined;
      if (evidenceId) {
        expect(signals).toContain(
          pipelineCase === 'error'
            ? 'http5xx-elevated'
            : 'latency-p95-over-500ms',
        );
      } else {
        expect(signals).toEqual([]);
      }
      return new Response(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              hypotheses: evidenceId
                ? [
                    {
                      cause: `Observed ${pipelineCase} symptom`,
                      evidenceIds: [evidenceId],
                      uncertainty:
                        'The fixture proves the symptom but does not establish a root cause.',
                      recommendedChecks: ['Review the bounded metric window.'],
                    },
                  ]
                : [],
            }),
          },
          prompt_eval_count: 20,
          eval_count: 10,
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    });
    const report = await new LocalOperationsModel({
      url: 'http://localhost:11434',
      model: 'fixture-contract-model',
      request: request as typeof fetch,
    }).analyze(project, input, evidence);

    if (pipelineCase === 'missing') {
      expect(request).not.toHaveBeenCalled();
      expect(report).toMatchObject({ model: null, hypotheses: [] });
      expect(report.missingData).toEqual(
        expect.arrayContaining(['requests: missing', 'errors: missing']),
      );
    } else {
      expect(request).toHaveBeenCalledTimes(1);
      expect(report.model).toBe('fixture-contract-model');
      expect(modelInput).not.toContain(appName);
      expect(modelInput).not.toContain('sum(increase(');
      if (pipelineCase === 'error' || pipelineCase === 'latency') {
        expect(report.hypotheses).toHaveLength(1);
        expect(report.hypotheses[0].evidenceIds).toEqual([
          pipelineCase === 'error' ? 'errors' : 'latency-p95',
        ]);
        expect(report.hypotheses[0].uncertainty).toContain(
          'Root cause is not confirmed.',
        );
      } else {
        expect(report.hypotheses).toEqual([]);
      }
    }
    expect(report.observations.find(item => item.id === 'errors')).toMatchObject({
      source: 'prometheus',
      query: expect.stringContaining(`service=${JSON.stringify(service)}`),
    });
    expect(report.missingData).toEqual(
      expect.arrayContaining([
        'Deployment evidence source is not configured',
        'Workload event source is not configured',
      ]),
    );
  });
});
