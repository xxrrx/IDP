import { InputError } from '@backstage/errors';

type Requester = (url: string, init?: RequestInit) => Promise<Response>;

export class DockerHubPublicRepoClient {
  constructor(private readonly request: Requester = fetch) {}

  private async call(url: string, init?: RequestInit) {
    try {
      return await this.request(url, {
        ...init,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error('Docker Hub repository request failed or timed out');
    }
  }

  async ensurePublic(account: string, repository: string, pat: string) {
    if (
      !/^[a-z0-9][a-z0-9_-]*$/.test(account) ||
      !/^[a-z][a-z0-9-]{1,39}$/.test(repository)
    ) {
      throw new InputError('Docker Hub repository identity is invalid');
    }
    if (!pat.trim()) throw new InputError('Docker Hub credential is missing');
    const url = `https://hub.docker.com/v2/namespaces/${account}/repositories/${repository}`;
    const inspect = async () => {
      const response = await this.call(url, {
        headers: { Accept: 'application/json' },
      });
      if (response.status === 404) return undefined;
      if (!response.ok)
        throw new Error(`Docker Hub repository lookup failed (${response.status})`);
      const info = (await response.json()) as Record<string, unknown>;
      if (
        info.name !== repository ||
        info.namespace !== account ||
        info.is_private !== false
      ) {
        throw new Error('Docker Hub repository is not public or has an unexpected identity');
      }
      return info;
    };
    if (await inspect()) return `docker.io/${account}/${repository}`;
    const login = await this.call('https://hub.docker.com/v2/users/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: account, password: pat }),
    });
    if (!login.ok)
      throw new Error(`Docker Hub login failed (${login.status})`);
    const auth = (await login.json()) as Record<string, unknown>;
    if (typeof auth.token !== 'string' || !auth.token)
      throw new Error('Docker Hub login returned no bearer token');
    const created = await this.call(
      `https://hub.docker.com/v2/namespaces/${account}/repositories`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          name: repository,
          namespace: account,
          description: 'Monolithic application image',
          registry: 'docker.io',
          is_private: false,
        }),
      },
    );
    if (created.status !== 201 && created.status !== 409)
      throw new Error(`Docker Hub repository creation failed (${created.status})`);
    if (!(await inspect()))
      throw new Error('Docker Hub public repository is not visible anonymously');
    return `docker.io/${account}/${repository}`;
  }
}
