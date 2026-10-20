import { redactTelemetry } from './aiOps';

describe('redactTelemetry', () => {
  it('does not expose a secret prefix at the display cutoff', () => {
    const secret = 'SYNTHETIC_CREDENTIAL_123456';
    const result = redactTelemetry(`${'x'.repeat(1995)}${secret}`, [secret]);

    expect(result).toHaveLength(2000);
    expect(result).not.toContain(secret.slice(0, 5));
  });
});
