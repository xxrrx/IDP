import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TemplateAction } from '@backstage/plugin-scaffolder-node';
import {
  createProvisionGithubActionsSecretsAction,
  GithubActionsSecretsApiClient,
  GithubActionsSecretsClient,
} from './scaffolderGithubSecrets';

// Explicit opt-in: this calls only read-only GitHub endpoints with a private,
// repository-scoped credential and never runs in the ordinary test suite.
const credentialPath = resolve(
  __dirname,
  '../../../../.secrets/github-o03-limited-token',
);
const describeLive =
  process.env.O03_LIVE_SECRETS_TEST === '1' && existsSync(credentialPath)
    ? describe
    : describe.skip;

describeLive('O03 controlled live Actions Secrets permission denial', () => {
  it('stops before writes and reports get-public-key HTTP 403', async () => {
    const limitedToken = readFileSync(credentialPath, 'utf8').trim();
    expect(limitedToken).toBeTruthy();
    const requests: string[] = [];
    const readOnlyRequest = (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      if (
        parsed.origin !== 'https://api.github.com' ||
        !parsed.pathname.startsWith('/repos/Ch3nT0/k05-rbac-1019a/') ||
        (init?.method ?? 'GET') !== 'GET'
      ) {
        throw new Error('Live O03 fixture permits only read-only app requests');
      }
      requests.push(parsed.pathname);
      return fetch(url, init);
    };
    const readOnlyClient = new GithubActionsSecretsApiClient(
      limitedToken,
      readOnlyRequest,
    );
    const noWrites = async (): Promise<never> => {
      throw new Error('Live O03 fixture blocks every mutation');
    };
    const client: GithubActionsSecretsClient = {
      validateProvisionTarget: (...args) =>
        readOnlyClient.validateProvisionTarget(...args),
      getPublicKey: (...args) => readOnlyClient.getPublicKey(...args),
      putSecret: noWrites,
      listSecretNames: noWrites,
      enableImageCi: noWrites,
      dispatchBootstrap: noWrites,
    };
    const output = jest.fn();
    const action = createProvisionGithubActionsSecretsAction({
      centralOwner: 'Ch3nT0',
      githubToken: limitedToken,
      dockerHubUsername: 'not-used',
      dockerHubToken: 'not-used',
      client,
    }) as unknown as TemplateAction;

    let error: Error | undefined;
    try {
      await action.handler({
        input: {
          repositoryName: 'k05-rbac-1019a',
          catalogOwner: 'group:default/backstage-users',
        },
        task: { id: 'o03-read-only-fixture' },
        output,
        logger: { info: jest.fn() },
        user: {
          ref: 'user:default/k05-user-a',
          entity: {
            apiVersion: 'backstage.io/v1alpha1',
            kind: 'User',
            metadata: { name: 'k05-user-a' },
            spec: { memberOf: ['backstage-users'] },
          },
        },
      } as never);
    } catch (caught) {
      error = caught as Error;
    }

    expect(error?.message).toContain('phase=get-public-key');
    expect(error?.message).toContain('Failure category: HTTP 403');
    expect(error?.message).not.toContain(limitedToken);
    expect(output).not.toHaveBeenCalled();
    expect(requests).toEqual(
      expect.arrayContaining([
        '/repos/Ch3nT0/k05-rbac-1019a/contents/.template-root',
        '/repos/Ch3nT0/k05-rbac-1019a/contents/catalog-info.yaml',
        '/repos/Ch3nT0/k05-rbac-1019a/contents/.github/workflows/ci.yaml',
        '/repos/Ch3nT0/k05-rbac-1019a/actions/secrets/public-key',
      ]),
    );
    expect(requests).toHaveLength(4);
  });
});
