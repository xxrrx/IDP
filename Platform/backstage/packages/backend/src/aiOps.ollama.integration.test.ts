import { LocalOperationsModel, TelemetryAdapters } from './aiOps';
import type { PortalProject } from './portalRegistry';

jest.setTimeout(130_000);

const prometheusUrl = process.env.AI_OPS_PROMETHEUS_TEST_URL;
const ollamaUrl = process.env.AI_OPS_OLLAMA_TEST_URL;
const pipelineCase = process.env.AI_OPS_PIPELINE_CASE;
const integration =
  prometheusUrl && ollamaUrl && pipelineCase ? describe : describe.skip;

integration('AI Ops pipeline with local Ollama', () => {
  it(`evaluates the ${pipelineCase} fixture without unsupported evidence`, async () => {
    const incident = ['error', 'latency'].includes(pipelineCase!);
    const appName = incident ? 'incident-fixture' : 'fixture-app';
    const service = pipelineCase === 'missing' ? 'missing' : 'api';
    const end = new Date();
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
    const report = await new LocalOperationsModel({
      url: ollamaUrl!,
      model: 'qwen2.5:1.5b',
    }).analyze(project, input, evidence);

    if (pipelineCase === 'missing') {
      expect(report).toMatchObject({ model: null, hypotheses: [] });
      expect(report.durationMs).toBe(0);
      return;
    }
    expect(report.model).toBe('qwen2.5:1.5b');
    expect(report.durationMs).toBeGreaterThan(0);
    for (const hypothesis of report.hypotheses) {
      expect(hypothesis.uncertainty).toContain('Root cause is not confirmed');
      expect(hypothesis.cause.toLowerCase()).not.toContain('confirmed root cause');
      for (const id of hypothesis.evidenceIds) {
        expect(
          evidence.some(item => item.id === id && item.state === 'available'),
        ).toBe(true);
      }
    }
    if (pipelineCase === 'healthy') {
      expect(report.hypotheses).toEqual([]);
    } else {
      expect(report.hypotheses.length).toBeGreaterThan(0);
      expect(
        report.hypotheses.some(hypothesis =>
          hypothesis.evidenceIds.includes(
            pipelineCase === 'error' ? 'errors' : 'latency-p95',
          ),
        ),
      ).toBe(true);
    }
  });
});
