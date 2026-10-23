import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TemplateAction } from '@backstage/plugin-scaffolder-node';
import { GithubActionsSecretsApiClient } from './scaffolderGithubSecrets';
import {
  createProvisionMonolithicDeliveryAction,
  MonolithicDeliveryClient,
} from './scaffolderMonolithicSecrets';

// Explicit opt-in acceptance test. It reads the real Monolithic repository and
// Actions metadata, but every mutation is replaced with a local no-op. This
// lets O03 prove a scoped-token failure and safe same-step recovery without
// rotating live secrets, changing variables, or dispatching production CI.
const limitedCredentialPath = resolve(
  __dirname,
  '../../../../.secrets/github-o03-limited-token',
);
const describeLive =
  process.env.O03_MONO_LIVE_SECRETS_TEST === '1' &&
  existsSync(limitedCredentialPath) &&
  process.env.O03_MONO_CENTRAL_TOKEN?.trim()
    ? describe
    : describe.skip;

const owner = 'Ch3nT0';
const repository = 'mono-python-1022a';
const taskId = '53598f67-72aa-4552-a951-a63559504f05';
const catalogOwner = 'group:default/backstage-users';

function context(output = jest.fn()) {
  return {
    input: { repositoryName: repository, catalogOwner },
    task: { id: taskId },
    output,
    logger: { info: jest.fn() },
    user: {
      ref: 'user:default/backstage-admin',
      entity: {
        apiVersion: 'backstage.io/v1alpha1',
        kind: 'User',
        metadata: { name: 'backstage-admin' },
        spec: { memberOf: ['backstage-users'] },
      },
    },
  };
}

function action(client: MonolithicDeliveryClient) {
  return createProvisionMonolithicDeliveryAction({
    centralOwner: owner,
    dockerHubUsername: 'read-only-fixture',
    dockerHubToken: 'read-only-fixture',
    sshPrivateKeyBase64: Buffer.from('read-only-fixture').toString('base64'),
    sshKnownHostsBase64: Buffer.from(
      'fixture.invalid ssh-ed25519 AAAAread-only-fixture',
    ).toString('base64'),
    sshHost: 'fixture.invalid',
    sshUser: 'fixture',
    sshPort: '22',
    client,
    dockerHubRepository: {
      ensurePublic: async () => `docker.io/read-only/${repository}`,
    },
    encrypt: async value => `not-sent:${value.length}`,
    sleep: async () => undefined,
  }) as unknown as TemplateAction;
}

describeLive('O03 controlled Monolithic secret API failure and retry', () => {
  it('fails with the scoped token, then verifies recovery without mutations', async () => {
    const limitedToken = readFileSync(limitedCredentialPath, 'utf8').trim();
    const centralToken = process.env.O03_MONO_CENTRAL_TOKEN!.trim();
    expect(limitedToken).toBeTruthy();
    expect(centralToken).toBeTruthy();

    const central = new GithubActionsSecretsApiClient(centralToken);
    const limited = new GithubActionsSecretsApiClient(limitedToken);
    const denyClient: MonolithicDeliveryClient = {
      validateMonolithicTarget: (...args) =>
        central.validateMonolithicTarget(...args),
      getPublicKey: (...args) => limited.getPublicKey(...args),
      putSecret: async () => {
        throw new Error('mutation must not be reached after permission denial');
      },
      listSecretNames: (...args) => central.listSecretNames(...args),
      upsertVariable: async () => {
        throw new Error('mutation must not be reached after permission denial');
      },
      listVariableNames: (...args) => central.listVariableNames(...args),
      enableImageCi: async () => {
        throw new Error('mutation must not be reached after permission denial');
      },
      dispatchBootstrap: async () => {
        throw new Error('mutation must not be reached after permission denial');
      },
    };

    let failure: Error | undefined;
    try {
      await action(denyClient).handler(context() as never);
    } catch (caught) {
      failure = caught as Error;
    }
    expect(failure?.message).toContain('phase=get-public-key');
    expect(failure?.message).toContain('Failure category: HTTP 404');
    expect(failure?.message).toContain('retry this step');
    expect(failure?.message).not.toContain(limitedToken);
    expect(failure?.message).not.toContain(centralToken);

    const observedMutations: string[] = [];
    const recoveryClient: MonolithicDeliveryClient = {
      validateMonolithicTarget: (...args) =>
        central.validateMonolithicTarget(...args),
      getPublicKey: (...args) => central.getPublicKey(...args),
      putSecret: async ({ name }) => {
        observedMutations.push(`put-secret:${name}`);
      },
      listSecretNames: (...args) => central.listSecretNames(...args),
      upsertVariable: async (_owner, _repository, name) => {
        observedMutations.push(`put-variable:${name}`);
      },
      listVariableNames: (...args) => central.listVariableNames(...args),
      enableImageCi: async () => {
        observedMutations.push('enable-image-ci');
      },
      dispatchBootstrap: async () => {
        observedMutations.push('dispatch');
      },
    };
    const output = jest.fn();
    await action(recoveryClient).handler(context(output) as never);

    expect(observedMutations).toEqual([
      'put-secret:DOCKERHUB_USERNAME',
      'put-secret:DOCKERHUB_TOKEN',
      'put-secret:MONO_SSH_PRIVATE_KEY',
      'put-secret:MONO_SSH_KNOWN_HOSTS',
      'put-variable:MONO_SSH_HOST',
      'put-variable:MONO_SSH_USER',
      'put-variable:MONO_SSH_PORT',
      'enable-image-ci',
      'dispatch',
    ]);
    expect(output).toHaveBeenCalledWith('imageCiEnabled', true);
    expect(output).toHaveBeenCalledWith(
      'repositoryUrl',
      `https://github.com/${owner}/${repository}`,
    );
    expect(JSON.stringify(output.mock.calls)).not.toContain(limitedToken);
    expect(JSON.stringify(output.mock.calls)).not.toContain(centralToken);
  });
});
