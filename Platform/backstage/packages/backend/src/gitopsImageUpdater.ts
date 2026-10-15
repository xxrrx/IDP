import { createPublicKey, verify as verifySignature } from 'node:crypto';

import { InputError } from '@backstage/errors';

import {
  GitopsFile,
  SharedGitopsClient,
} from './scaffolderSharedGitops';
import { DNS_NAME_PATTERN } from './scaffolderMicroserviceInput';

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ISSUER = 'https://token.actions.githubusercontent.com';

export type GithubOidcClaims = {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  repository: string;
  repository_id: string;
  ref: string;
  sha: string;
  run_id: string;
  run_attempt?: string;
};

export interface OidcVerifier {
  verify(token: string, audience: string): Promise<GithubOidcClaims>;
}

type GithubJwk = JsonWebKey & { kid?: string; alg?: string };

export class GithubActionsOidcVerifier implements OidcVerifier {
  private keys?: { expires: number; values: GithubJwk[] };

  constructor(private readonly request: typeof fetch = fetch) {}

  private async getKeys() {
    if (this.keys && this.keys.expires > Date.now()) return this.keys.values;
    const discovery = await this.request(`${ISSUER}/.well-known/openid-configuration`);
    if (!discovery.ok) throw new InputError('Cannot load GitHub OIDC discovery');
    const { issuer, jwks_uri: jwksUri } = await discovery.json();
    if (issuer !== ISSUER || typeof jwksUri !== 'string' || !jwksUri.startsWith(`${ISSUER}/`)) {
      throw new InputError('GitHub OIDC discovery is invalid');
    }
    const response = await this.request(jwksUri);
    if (!response.ok) throw new InputError('Cannot load GitHub OIDC signing keys');
    const { keys } = await response.json();
    if (!Array.isArray(keys)) throw new InputError('GitHub OIDC signing keys are invalid');
    this.keys = { expires: Date.now() + 5 * 60_000, values: keys };
    return keys as GithubJwk[];
  }

  async verify(token: string, audience: string) {
    const parts = token.split('.');
    if (parts.length !== 3) throw new InputError('OIDC token is malformed');
    let header: { alg?: string; kid?: string };
    let claims: GithubOidcClaims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    } catch {
      throw new InputError('OIDC token is malformed');
    }
    if (header.alg !== 'RS256' || !header.kid) {
      throw new InputError('OIDC token signing algorithm is not allowed');
    }
    const key = (await this.getKeys()).find(candidate => candidate.kid === header.kid);
    if (!key) throw new InputError('OIDC token signing key is unknown');
    const valid = verifySignature(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      createPublicKey({ key, format: 'jwk' }),
      Buffer.from(parts[2], 'base64url'),
    );
    const now = Math.floor(Date.now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!valid || claims.iss !== ISSUER || !audiences.includes(audience)) {
      throw new InputError('OIDC token issuer, signature or audience is invalid');
    }
    if (!Number.isInteger(claims.exp) || claims.exp <= now || (claims.nbf ?? 0) > now + 30) {
      throw new InputError('OIDC token is expired or not yet valid');
    }
    return claims;
  }
}

export interface ImageUpdaterClient extends SharedGitopsClient {
  compareCommits(
    owner: string,
    repo: string,
    base: string,
    head: string,
  ): Promise<'ahead' | 'behind' | 'identical' | 'diverged'>;
}

export class GithubImageUpdaterClient implements ImageUpdaterClient {
  constructor(private readonly delegate: SharedGitopsClient, private readonly token: string) {}
  getRepository(owner: string, repo: string) { return this.delegate.getRepository(owner, repo); }
  getHead(owner: string, repo: string, branch: string) { return this.delegate.getHead(owner, repo, branch); }
  getFiles(owner: string, repo: string, prefix: string, ref: string) { return this.delegate.getFiles(owner, repo, prefix, ref); }
  createCommit(input: Parameters<SharedGitopsClient['createCommit']>[0]) { return this.delegate.createCommit(input); }
  updateBranch(input: Parameters<SharedGitopsClient['updateBranch']>[0]) { return this.delegate.updateBranch(input); }

  async compareCommits(owner: string, repo: string, base: string, head: string) {
    const response = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/compare/${base}...${head}`,
      { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${this.token}` } },
    );
    if (!response.ok) throw new Error(`GitHub API ${response.status}`);
    return (await response.json()).status;
  }
}

type UpdateRequest = {
  app: string;
  service: string;
  sourceSha: string;
  imageDigest: string;
  runId: string;
};

function parseCurrentImage(content: string, expectedRepository: string) {
  const lines = content.split('\n');
  const matches = lines.flatMap((line, index) => {
    const match = line.match(/^(\s*image:\s*)(\S+)(\s*)$/);
    return match ? [{ index, prefix: match[1], image: match[2], suffix: match[3] }] : [];
  });
  if (matches.length !== 1) throw new InputError('Deployment must contain exactly one image field');
  const current = matches[0];
  const split = current.image.lastIndexOf(':');
  if (split < 0 || current.image.slice(0, split) !== expectedRepository) {
    throw new InputError('Current deployment image is outside the allowed repository');
  }
  return { lines, current, tag: current.image.slice(split + 1) };
}

export function createGitopsImageUpdater(options: {
  owner: string;
  repository: string;
  branch: string;
  dockerHubAccount: string;
  audience: string;
  client: ImageUpdaterClient;
  verifier: OidcVerifier;
  maxAttempts?: number;
}) {
  return async (authorization: string | undefined, input: UpdateRequest) => {
    if (!authorization?.startsWith('Bearer ')) throw new InputError('GitHub OIDC bearer token is required');
    if (!DNS_NAME_PATTERN.test(input.app) || !DNS_NAME_PATTERN.test(input.service)) {
      throw new InputError('App and service must be lowercase DNS-compatible names');
    }
    if (!SHA_PATTERN.test(input.sourceSha) || !DIGEST_PATTERN.test(input.imageDigest)) {
      throw new InputError('Source SHA or image digest is invalid');
    }
    const claims = await options.verifier.verify(authorization.slice(7), options.audience);
    if (
      claims.repository !== `${options.owner}/${input.app}` ||
      claims.ref !== 'refs/heads/main' ||
      claims.sha !== input.sourceSha ||
      claims.run_id !== input.runId ||
      !/^\d+$/.test(claims.repository_id)
    ) {
      throw new InputError('OIDC claims do not match the requested app, main ref, run and source SHA');
    }

    const appPath = `apps/${input.app}`;
    const deploymentPath = `${appPath}/services/${input.service}/deployment.yaml`;
    const markerPath = `${appPath}/.portal-ownership.json`;
    const repository = `docker.io/${options.dockerHubAccount}/${input.app}-${input.service}`;
    const image = `${repository}:${input.sourceSha}`;

    for (let attempt = 1; attempt <= (options.maxAttempts ?? 3); attempt += 1) {
      const head = await options.client.getHead(options.owner, options.repository, options.branch);
      const files = await options.client.getFiles(options.owner, options.repository, appPath, head.treeSha);
      const marker = files.find(file => file.path === markerPath);
      const deployment = files.find(file => file.path === deploymentPath);
      if (!marker || !deployment) throw new InputError('Owned app/service GitOps path does not exist');
      let ownership: { appName?: string; appRepositoryId?: number };
      try { ownership = JSON.parse(marker.content); } catch { throw new InputError('GitOps ownership marker is invalid'); }
      if (ownership.appName !== input.app || String(ownership.appRepositoryId) !== claims.repository_id) {
        throw new InputError('Repository ID is not authorized for this GitOps app path');
      }
      const parsed = parseCurrentImage(deployment.content, repository);
      if (parsed.tag === input.sourceSha) {
        return { state: 'unchanged' as const, commitSha: head.commitSha, image, imageDigest: input.imageDigest };
      }
      if (SHA_PATTERN.test(parsed.tag)) {
        const relation = await options.client.compareCommits(
          options.owner,
          input.app,
          parsed.tag,
          input.sourceSha,
        );
        if (relation !== 'ahead') throw new InputError('Stale or divergent source SHA cannot replace the current image');
      } else if (parsed.tag !== 'bootstrap') {
        throw new InputError('Current image tag is not an immutable source SHA');
      }
      parsed.lines[parsed.current.index] = `${parsed.current.prefix}${image}${parsed.current.suffix}`;
      const changed: GitopsFile = { path: deploymentPath, content: parsed.lines.join('\n') };
      const commitSha = await options.client.createCommit({
        owner: options.owner,
        repo: options.repository,
        branch: options.branch,
        parent: head,
        message: `Deploy ${input.app}/${input.service} at ${input.sourceSha}`,
        files: [changed],
      });
      try {
        await options.client.updateBranch({
          owner: options.owner,
          repo: options.repository,
          branch: options.branch,
          commitSha,
        });
        return { state: 'updated' as const, commitSha, image, imageDigest: input.imageDigest };
      } catch (error) {
        if ((error as { status?: number }).status !== 422 || attempt === (options.maxAttempts ?? 3)) throw error;
      }
    }
    throw new Error('GitOps update attempts exhausted');
  };
}
