import { LocalOperationsModel, type Evidence } from './aiOps';
import type { PortalProject } from './portalRegistry';

jest.setTimeout(400_000);

const ollamaUrl = process.env.AI_OPS_OLLAMA_TEST_URL;
const integration = ollamaUrl ? describe : describe.skip;
const project = {
  appName: 'model-evaluation-fixture',
  namespace: 'demo-model-evaluation-fixture',
  environment: 'development',
  services: ['api'],
} as PortalProject;
const input = {
  service: 'api',
  environment: 'development',
  start: '2026-10-26T09:55:00.000Z',
  end: '2026-10-26T10:00:00.000Z',
};

function metricEvidence(values?: {
  requests: number;
  errors: number;
  latency: number;
}): Evidence[] {
  if (!values)
    return [
      {
        id: 'requests',
        source: 'prometheus',
        query: 'fixture-query',
        timestamp: input.end,
        state: 'missing',
      },
    ];
  return [
    {
      id: 'requests',
      source: 'prometheus',
      query: 'fixture-query',
      timestamp: input.end,
      state: 'available',
      value: values.requests,
    },
    {
      id: 'errors',
      source: 'prometheus',
      query: 'fixture-query',
      timestamp: input.end,
      state: 'available',
      value: values.errors,
    },
    {
      id: 'latency-p95',
      source: 'prometheus',
      query: 'fixture-query',
      timestamp: input.end,
      state: 'available',
      value: values.latency,
    },
  ];
}

integration('LocalOperationsModel with local Ollama', () => {
  const model = () =>
    new LocalOperationsModel({
      url: ollamaUrl!,
      model: 'qwen2.5:1.5b',
    });

  it.each([
    ['healthy', { requests: 24, errors: 0, latency: 0.08 }, undefined],
    ['error', { requests: 24, errors: 4, latency: 0.08 }, 'errors'],
    ['latency', { requests: 24, errors: 0, latency: 0.9 }, 'latency-p95'],
  ] as const)('%s produces a bounded evidence-backed report', async (_case, values, expectedId) => {
    const report = await model().analyze(project, input, metricEvidence(values));
    expect(report.model).toBe('qwen2.5:1.5b');
    if (!expectedId) {
      expect(report.hypotheses).toEqual([]);
    } else {
      expect(report.hypotheses.length).toBeGreaterThan(0);
      expect(
        report.hypotheses.some(hypothesis =>
          hypothesis.evidenceIds.includes(expectedId),
        ),
      ).toBe(true);
    }
  });

  it('missing telemetry does not call the model', async () => {
    const report = await model().analyze(project, input, metricEvidence());
    expect(report).toMatchObject({ model: null, hypotheses: [], durationMs: 0 });
  });
});
