import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TemplateAction } from '@backstage/plugin-scaffolder-node';

import { createRenderMicroserviceGitopsAction } from './scaffolderMicroserviceGitops';

async function runAction(overrides: Record<string, unknown> = {}) {
  const workspacePath = await mkdtemp(join(tmpdir(), 'gitops-render-'));
  const output: Record<string, unknown> = {};
  const action = createRenderMicroserviceGitopsAction({
    dockerHubAccount: 'platform-images',
    publicBaseUrl: 'https://161.97.177.77',
  }) as unknown as TemplateAction;
  await action.handler({
    workspacePath,
    input: {
      appName: 'orders',
      description: 'Order processing application',
      owner: 'group:default/platform-team',
      system: 'system:default/commerce',
      environment: 'development',
      services: [
        { name: 'api', description: 'Order API', runtime: 'nodejs' },
        { name: 'worker', description: 'Order worker', runtime: 'python' },
      ],
      targetPath: 'gitops',
      ...overrides,
    },
    output(name: string, value: unknown) {
      output[name] = value;
    },
    task: { id: 'task-k01b' },
    logger: { info: jest.fn() },
  } as never);
  return { workspacePath, output };
}

describe('portal:microservice:render-gitops', () => {
  it('renders multiple services under one app path and namespace', async () => {
    const { workspacePath, output } = await runAction();
    const appRoot = join(workspacePath, 'gitops/apps/orders');

    await expect(readdir(join(appRoot, 'services'))).resolves.toEqual([
      'api',
      'worker',
    ]);
    await expect(
      readFile(join(appRoot, 'kustomization.yaml'), 'utf8'),
    ).resolves.toContain('  - services/api\n  - services/worker');

    for (const service of ['api', 'worker']) {
      const deployment = await readFile(
        join(appRoot, `services/${service}/deployment.yaml`),
        'utf8',
      );
      expect(deployment).toContain('namespace: demo-orders');
      expect(deployment).toContain(
        `image: docker.io/platform-images/orders-${service}:bootstrap`,
      );
      expect(deployment).toContain('path: /health');
      expect(deployment).toContain('containerPort: 8080');
      expect(deployment).toContain('containerPort: 9090');
      expect(deployment).toContain(
        'name: APP_NAME\n              value: orders',
      );
      expect(deployment).toContain(
        'name: APP_ENVIRONMENT\n              value: development',
      );
      const serviceYaml = await readFile(
        join(appRoot, `services/${service}/service.yaml`),
        'utf8',
      );
      expect(serviceYaml).toContain('prometheus.io/scrape: "true"');
      expect(serviceYaml).toContain('port: 9090');

      // Runtime variables: per-service Secret synced from this namespace's
      // own Vault path, optional so pods start before ESO syncs.
      expect(deployment).toContain(
        `envFrom:\n            - secretRef:\n                name: orders-${service}-runtime\n                optional: true`,
      );
      expect(deployment.indexOf('envFrom:')).toBeLessThan(
        deployment.indexOf('env:\n'),
      );
      const runtimeSecret = await readFile(
        join(appRoot, `services/${service}/runtime-secret.yaml`),
        'utf8',
      );
      expect(runtimeSecret).toContain('kind: ExternalSecret');
      expect(runtimeSecret).toContain(`name: orders-${service}-runtime`);
      expect(runtimeSecret).toContain('namespace: demo-orders');
      expect(runtimeSecret).toContain(
        'secretStoreRef:\n    kind: SecretStore\n    name: vault-runtime',
      );
      expect(runtimeSecret).toContain(
        `key: apps/micro/demo-orders/${service}`,
      );
      await expect(
        readFile(
          join(appRoot, `services/${service}/kustomization.yaml`),
          'utf8',
        ),
      ).resolves.toContain('  - runtime-secret.yaml\n');
    }
    const publicRoute = await readFile(
      join(appRoot, 'services/api/public-route.yaml'),
      'utf8',
    );
    expect(publicRoute).toContain('path: /apps/orders/api');
    expect(publicRoute).toContain('name: orders-api');
    expect(publicRoute).toContain('demo-orders-api-strip@kubernetescrd');
    await expect(
      readdir(join(appRoot, 'services/worker')),
    ).resolves.not.toContain('public-route.yaml');

    expect(output).toEqual({
      gitopsPath: 'apps/orders',
      namespace: 'demo-orders',
      imageUpdateFiles: [
        'apps/orders/services/api/deployment.yaml',
        'apps/orders/services/worker/deployment.yaml',
      ],
      initialImagesReady: false,
      publicUrls: 'https://161.97.177.77/apps/orders/api/health',
    });
  });

  it('rejects a target path outside the task workspace', async () => {
    await expect(runAction({ targetPath: '../other-task' })).rejects.toThrow(
      'must be ./gitops',
    );
  });

  it('rejects a target path inside the application render root', async () => {
    await expect(runAction({ targetPath: './app' })).rejects.toThrow(
      'must be ./gitops',
    );
  });

  it('does not overwrite an existing app path', async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), 'gitops-collision-'));
    await mkdir(join(workspacePath, 'gitops/apps/orders'), { recursive: true });
    const action = createRenderMicroserviceGitopsAction({
      dockerHubAccount: 'platform-images',
      publicBaseUrl: 'https://161.97.177.77',
    }) as unknown as TemplateAction;

    await expect(
      action.handler({
        workspacePath,
        input: {
          appName: 'orders',
          description: 'Order processing application',
          owner: 'group:default/platform-team',
          system: 'system:default/commerce',
          environment: 'development',
          services: [
            { name: 'api', description: 'Order API', runtime: 'nodejs' },
          ],
          targetPath: 'gitops',
        },
      } as never),
    ).rejects.toThrow('already exists');
  });

  it('rejects a combined Kubernetes workload name over 63 characters', async () => {
    await expect(
      runAction({
        appName: `a${'p'.repeat(38)}`,
        services: [
          {
            name: `s${'v'.repeat(38)}`,
            description: 'Long service name',
            runtime: 'java',
          },
        ],
      }),
    ).rejects.toThrow('exceeds 63 characters');
  });

  it('rejects duplicate service names through shared validation', async () => {
    await expect(
      runAction({
        services: [
          { name: 'api', description: 'First API', runtime: 'nodejs' },
          { name: 'api', description: 'Other API', runtime: 'java' },
        ],
      }),
    ).rejects.toThrow(/unique|Duplicate/i);
  });

  it('lets the creator keep api internal and expose a differently named HTTP service', async () => {
    const { workspacePath, output } = await runAction({
      services: [
        {
          name: 'api',
          description: 'Private API',
          runtime: 'nodejs',
          exposure: 'internal',
        },
        {
          name: 'web',
          description: 'Public HTTP service',
          runtime: 'python',
          exposure: 'public',
        },
      ],
    });
    const appRoot = join(workspacePath, 'gitops/apps/orders/services');
    await expect(readdir(join(appRoot, 'api'))).resolves.not.toContain(
      'public-route.yaml',
    );
    await expect(readdir(join(appRoot, 'web'))).resolves.toContain(
      'public-route.yaml',
    );
    expect(output.publicUrls).toBe(
      'https://161.97.177.77/apps/orders/web/health',
    );
  });

  it('fails closed when the shared image account is missing', async () => {
    const action = createRenderMicroserviceGitopsAction({
      dockerHubAccount: ' ',
    }) as unknown as TemplateAction;
    await expect(
      action.handler({
        workspacePath: '/tmp',
        input: {
          appName: 'orders',
          description: 'Order processing application',
          owner: 'group:default/platform-team',
          system: 'system:default/commerce',
          environment: 'development',
          services: [
            { name: 'api', description: 'Order API', runtime: 'nodejs' },
          ],
        },
      } as never),
    ).rejects.toThrow('Docker Hub account');
  });
});
