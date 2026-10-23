import { parseMonolithicStatus, MonolithicStatusReader } from './monolithicStatus';

const sha = 'a'.repeat(40);
const imageId = `sha256:${'b'.repeat(64)}`;

describe('Monolithic Docker status boundary', () => {
  it('accepts only structured, validated host observations', () => {
    expect(parseMonolithicStatus(JSON.stringify({
      state: 'running', health: 'healthy', sourceSha: sha, imageId,
      imageDigest: `sha256:${'c'.repeat(64)}`,
      imageRepository: 'docker.io/ledoanmanh/orders',
      startedAt: '2026-10-22T02:37:02Z', observedAt: '2026-10-22T04:00:00Z',
    }))).toMatchObject({ state: 'running', health: 'healthy', sourceSha: sha });
    expect(parseMonolithicStatus('{"state":"unallocated","observedAt":"2026-10-22T04:00:00Z"}'))
      .toEqual({ state: 'unallocated', observedAt: '2026-10-22T04:00:00Z' });
    expect(() => parseMonolithicStatus(JSON.stringify({
      state: 'running', health: 'healthy', sourceSha: 'wrong', imageId,
      imageRepository: 'docker.io/ledoanmanh/orders',
      startedAt: '2026-10-22T02:37:02Z', observedAt: '2026-10-22T04:00:00Z',
    }))).toThrow('invalid status');
    expect(() => parseMonolithicStatus('warning\n{"state":"running"}'))
      .toThrow('invalid status');
    expect(() => parseMonolithicStatus(JSON.stringify({
      state: 'running', health: 'healthy', sourceSha: sha, imageId,
      imageDigest: 'latest', imageRepository: 'docker.io/ledoanmanh/orders',
      startedAt: '2026-10-22T02:37:02Z', observedAt: '2026-10-22T04:00:00Z',
    }))).toThrow('invalid status');
  });

  it('rejects unsafe service names before opening an SSH process', async () => {
    const reader = new MonolithicStatusReader({});
    await expect(reader.read('orders;id')).rejects.toThrow('Invalid application name');
  });
});
