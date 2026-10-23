import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { InputError } from '@backstage/errors';

const execute = promisify(execFile);

export type MonolithicStatus = {
  state: 'unallocated' | 'absent' | 'running' | 'created' | 'restarting' | 'exited' | 'dead' | 'paused';
  health?: 'healthy' | 'unhealthy';
  sourceSha?: string;
  imageId?: string;
  imageDigest?: string;
  imageRepository?: string;
  startedAt?: string;
  observedAt: string;
};

export function parseMonolithicStatus(stdout: string): MonolithicStatus {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error('Docker host returned invalid status');
  }
  const states = ['unallocated', 'absent', 'running', 'created', 'restarting', 'exited', 'dead', 'paused'];
  if (!value || !states.includes(String(value.state)) ||
      typeof value.observedAt !== 'string' || !Number.isFinite(Date.parse(value.observedAt))) {
    throw new Error('Docker host returned invalid status');
  }
  if (value.state === 'unallocated')
    return { state: 'unallocated', observedAt: value.observedAt };
  if (typeof value.imageRepository !== 'string' ||
      !/^docker\.io\/[a-z0-9][a-z0-9_-]*\/[a-z][a-z0-9-]*$/.test(value.imageRepository)) {
    throw new Error('Docker host returned invalid status');
  }
  if (value.state === 'absent')
    return { state: 'absent', imageRepository: value.imageRepository, observedAt: value.observedAt };
  if (!['healthy', 'unhealthy'].includes(String(value.health)) ||
      typeof value.sourceSha !== 'string' || !/^[0-9a-f]{40}$/.test(value.sourceSha) ||
      typeof value.imageId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.imageId) ||
      (value.imageDigest !== undefined &&
        (typeof value.imageDigest !== 'string' ||
          (value.imageDigest !== '' && !/^sha256:[0-9a-f]{64}$/.test(value.imageDigest)))) ||
      typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) {
    throw new Error('Docker host returned invalid status');
  }
  return value as MonolithicStatus;
}

export class MonolithicStatusReader {
  constructor(private readonly config: {
    host?: string;
    user?: string;
    port?: string;
    privateKeyBase64?: string;
    knownHostsBase64?: string;
  }) {}

  async read(appName: string): Promise<MonolithicStatus> {
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(appName))
      throw new InputError('Invalid application name');
    const { host, user, port, privateKeyBase64, knownHostsBase64 } = this.config;
    if (!host || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host) ||
        !user || !/^[a-z_][a-z0-9_-]*$/.test(user) ||
        !port || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535 ||
        !privateKeyBase64 || !knownHostsBase64) {
      throw new Error('Docker host observer is not configured');
    }
    const key = Buffer.from(privateKeyBase64, 'base64').toString('utf8');
    const knownHosts = Buffer.from(knownHostsBase64, 'base64').toString('utf8');
    if (!key.includes('-----BEGIN OPENSSH PRIVATE KEY-----') ||
        !knownHosts.includes(host)) {
      throw new Error('Docker host observer credentials are invalid');
    }
    const dir = await mkdtemp(join(tmpdir(), 'mono-status-'));
    try {
      const keyPath = join(dir, 'key');
      const knownHostsPath = join(dir, 'known_hosts');
      await writeFile(keyPath, key, { mode: 0o600 });
      await writeFile(knownHostsPath, knownHosts, { mode: 0o600 });
      let stdout: string;
      try {
        ({ stdout } = await execute('ssh', [
          '-T', '-F', '/dev/null', '-i', keyPath, '-p', port,
          '-o', `UserKnownHostsFile=${knownHostsPath}`,
          '-o', 'GlobalKnownHostsFile=/dev/null',
          '-o', 'StrictHostKeyChecking=yes',
          '-o', 'UpdateHostKeys=no',
          '-o', 'IdentitiesOnly=yes',
          '-o', 'BatchMode=yes',
          '-o', 'ConnectTimeout=5',
          '-o', 'LogLevel=ERROR',
          `${user}@${host}`, `status ${appName}`,
        ], { timeout: 10_000, maxBuffer: 8_192 }));
      } catch {
        throw new Error('Docker host status unavailable');
      }
      return parseMonolithicStatus(stdout);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
