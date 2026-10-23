import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TemplateAction } from '@backstage/plugin-scaffolder-node';
import {
  createProvisionGithubActionsSecretsAction,
  GithubActionsSecretsApiClient,
  GithubActionsSecretsClient,
} from './scaffolderGithubSecrets';

// Explicit opt-in acceptance test. It reads the live app repository and
// Actions metadata, but replaces every mutation with a local recorder. This
// proves denial and same-step recovery without rotating secrets, changing the
// CI gate, or dispatching a production workflow.
const credentialPath = resolve(
  __dirname,
  '../../../../.secrets/github-o03-limited-token',
);
const describeLive =
  process.env.O03_LIVE_SECRETS_TEST === '1' &&
  existsSync(credentialPath) &&
  process.env.O03_MICRO_CENTRAL_TOKEN?.trim()
    ? describe
    : describe.skip;

describeLive('O03 controlled Microservice secret API failure and retry', () => {
  it('fails with the scoped token, then verifies recovery without mutations', async () => {
    const limitedToken = readFileSync(credentialPath, 'utf8').trim();
    const centralToken = process.env.O03_MICRO_CENTRAL_TOKEN!.trim();
    expect(limitedToken).toBeTruthy();
    expect(centralToken).toBeTruthy();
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

    const centralClient = new GithubActionsSecretsApiClient(centralToken);
    const observedMutations: string[] = [];
    const recoveryClient: GithubActionsSecretsClient = {
      validateProvisionTarget: (...args) =>
        centralClient.validateProvisionTarget(...args),
      getPublicKey: (...args) => centralClient.getPublicKey(...args),
      putSecret: async ({ name }) => {
        observedMutations.push(`put-secret:${name}`);
      },
      listSecretNames: (...args) => centralClient.listSecretNames(...args),
      enableImageCi: async () => {
        observedMutations.push('enable-image-ci');
      },
      dispatchBootstrap: async () => {
        observedMutations.push('dispatch');
      },
    };
    const recoveryOutput = jest.fn();
    const recoveryAction = createProvisionGithubActionsSecretsAction({
      centralOwner: 'Ch3nT0',
      dockerHubUsername: 'read-only-fixture',
      dockerHubToken: 'read-only-fixture',
      client: recoveryClient,
      encrypt: async value => `not-sent:${value.length}`,
      sleep: async () => undefined,
    }) as unknown as TemplateAction;

    await recoveryAction.handler({
      input: {
        repositoryName: 'k05-rbac-1019a',
        catalogOwner: 'group:default/backstage-users',
      },
      task: { id: 'o03-read-only-fixture' },
      output: recoveryOutput,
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

    expect(observedMutations).toEqual([
      'put-secret:DOCKERHUB_USERNAME',
      'put-secret:DOCKERHUB_TOKEN',
      'enable-image-ci',
      'dispatch',
    ]);
    expect(recoveryOutput).toHaveBeenCalledWith('imageCiEnabled', true);
    expect(recoveryOutput).toHaveBeenCalledWith(
      'repositoryUrl',
      'https://github.com/Ch3nT0/k05-rbac-1019a',
    );
    expect(JSON.stringify(recoveryOutput.mock.calls)).not.toContain(
      limitedToken,
    );
    expect(JSON.stringify(recoveryOutput.mock.calls)).not.toContain(
      centralToken,
    );
  });
});
