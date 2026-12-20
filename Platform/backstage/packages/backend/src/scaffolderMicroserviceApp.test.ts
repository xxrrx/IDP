import { TemplateAction } from '@backstage/plugin-scaffolder-node';
import { ConfigReader } from '@backstage/config';
import { ScmIntegrations } from '@backstage/integration';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';

import {
  createRenderMicroserviceAppAction,
  createWorkspaceRender,
} from './scaffolderMicroserviceApp';
import { createRenderMicroserviceGitopsAction } from './scaffolderMicroserviceGitops';

const baseInput = {
  appName: 'orders',
  description: 'Orders application',
  owner: 'group:default/platform',
  system: 'system:default/commerce',
  environment: 'development',
  services: [
    { name: 'api', description: 'HTTP API', runtime: 'nodejs' as const },
    { name: 'worker', description: 'Queue worker', runtime: 'python' as const },
  ],
};

async function run(input = baseInput, workspacePath?: string) {
  const render = jest.fn().mockResolvedValue(undefined);
  const action = createRenderMicroserviceAppAction({
    render,
    githubOwner: 'central-platform',
    sharedGitopsRepo: 'platform-gitops',
    dockerHubAccount: 'ledoanmanh',
  }) as unknown as TemplateAction;
  await action.handler({
    input,
    workspacePath:
      workspacePath ??
      `/tmp/microservice-action-${process.pid}-${Date.now()}-${Math.random()}`,
    task: { id: 'task-1' },
    logger: { info: jest.fn() },
  } as never);
  return render;
}

describe('portal:microservice:render-app', () => {
  it('enables task recovery before advertising checkpoint retry', async () => {
    const config = YAML.parse(
      await readFile(
        path.resolve(__dirname, '../../../app-config.yaml'),
        'utf8',
      ),
    );
    const template = YAML.parse(
      await readFile(
        path.resolve(
          __dirname,
          '../../../examples/templates/microservice/template.yaml',
        ),
        'utf8',
      ),
    );
    const stepIds = template.spec.steps.map((step: { id: string }) => step.id);

    expect(config.scaffolder.taskRecovery.enabled).toBe(true);
    expect(stepIds.indexOf('provision-actions-secrets')).toBeGreaterThan(
      stepIds.indexOf('reserve-gitops-path'),
    );
    expect(template.spec.output.text).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'Retry and recovery',
          content: expect.stringContaining('checkpoint'),
        }),
      ]),
    );
  });

  it('renders one app root and one isolated directory per service', async () => {
    const render = await run();
    expect(render.mock.calls.map(call => call[0].targetPath)).toEqual([
      './app',
      './app/services/api',
      './app/services/worker',
    ]);
    expect(render.mock.calls.map(call => call[0].url)).toEqual([
      './skeleton/app',
      './skeleton/nodejs',
      './skeleton/python',
    ]);
    expect(render.mock.calls[1][0].values).toMatchObject({
      appName: 'orders',
      serviceName: 'api',
      namespace: 'demo-orders',
    });
  });

  it.each([
    ['empty list', { ...baseInput, services: [] }, /At least one service/],
    [
      'duplicate names',
      {
        ...baseInput,
        services: [baseInput.services[0], baseInput.services[0]],
      },
      /duplicated/,
    ],
    [
      'path traversal',
      {
        ...baseInput,
        services: [
          {
            name: '../escape',
            description: 'escape',
            runtime: 'java' as const,
          },
        ],
      },
      /DNS-compatible/,
    ],
    [
      'overlong Kubernetes name',
      {
        ...baseInput,
        appName: 'a'.repeat(40),
        services: [
          {
            name: 'b'.repeat(24),
            description: 'bad',
            runtime: 'java' as const,
          },
        ],
      },
      /exceeds 63/,
    ],
  ])('rejects %s before rendering', async (_label, input, error) => {
    await expect(run(input as typeof baseInput)).rejects.toThrow(error);
  });

  it('refuses to overwrite an existing app render target', async () => {
    const workspace = await mkdtemp(
      path.join(os.tmpdir(), 'render-collision-'),
    );
    await mkdir(path.join(workspace, 'app'));
    try {
      await expect(run(baseInput, workspace)).rejects.toThrow(
        'render target already exists',
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('renders two real apps through fetch:template', async () => {
    const preservedRoot = process.env.MICRO_RENDER_OUTPUT;
    const outputRoot = preservedRoot
      ? path.resolve(preservedRoot)
      : await mkdtemp(path.join(os.tmpdir(), 'real-app-render-'));
    await mkdir(outputRoot, { recursive: true });
    const templatePath = path.resolve(
      __dirname,
      '../../../examples/templates/microservice/template.yaml',
    );
    const render = createWorkspaceRender(
      ScmIntegrations.fromConfig(new ConfigReader({})),
      {
        readTree: async () => {
          throw new Error('local render must not use the URL reader');
        },
      },
    );
    const action = createRenderMicroserviceAppAction({
      render,
      githubOwner: 'central-platform',
      sharedGitopsRepo: 'platform-gitops',
      dockerHubAccount: 'ledoanmanh',
      publicBaseUrl: 'https://161.97.177.77',
    }) as unknown as TemplateAction;
    const gitopsAction = createRenderMicroserviceGitopsAction({
      dockerHubAccount: 'platform-images',
      publicBaseUrl: 'https://161.97.177.77',
    }) as unknown as TemplateAction;
    const apps = [
      baseInput,
      {
        ...baseInput,
        appName: 'billing',
        description: 'Billing application',
        services: [
          {
            name: 'api',
            description: 'Billing API',
            runtime: 'java' as const,
          },
        ],
      },
    ];
    try {
      for (const input of apps) {
        const workspace = path.join(outputRoot, input.appName);
        await mkdir(workspace, { recursive: true });
        await action.handler({
          input,
          workspacePath: workspace,
          templateInfo: { baseUrl: pathToFileURL(templatePath).href },
          task: { id: `real-render-${input.appName}` },
          logger: new Proxy({}, { get: () => jest.fn() }),
          checkpoint: async ({ fn }: { fn: () => Promise<unknown> }) => fn(),
          output: () => undefined,
          createTemporaryDirectory: async () =>
            mkdtemp(path.join(os.tmpdir(), 'fetch-template-')),
          getInitiatorCredentials: async () => ({
            principal: { type: 'none' },
          }),
        } as never);
        await gitopsAction.handler({
          input: { ...input, targetPath: './gitops' },
          workspacePath: workspace,
          task: { id: `real-gitops-render-${input.appName}` },
          logger: { info: jest.fn() },
          output: () => undefined,
        } as never);
      }

      await expect(
        readFile(
          path.join(outputRoot, 'orders/app/services/api/src/server.js'),
          'utf8',
        ),
      ).resolves.toContain("request.url === '/health'");
      await expect(
        readFile(
          path.join(outputRoot, 'orders/app/services/worker/src/server.py'),
          'utf8',
        ),
      ).resolves.toContain('self.path == "/health"');
      await expect(
        readFile(path.join(outputRoot, 'orders/app/catalog-info.yaml'), 'utf8'),
      ).resolves.toContain('central-platform/orders');
      await expect(
        readFile(path.join(outputRoot, 'orders/app/catalog-info.yaml'), 'utf8'),
      ).resolves.toContain(
        'https://argocd.example.test/#/applications/argocd/orders',
      );
      const ordersCatalog = YAML.parse(
        await readFile(
          path.join(outputRoot, 'orders/app/catalog-info.yaml'),
          'utf8',
        ),
      );
      const webLinks = ordersCatalog.metadata.links.filter(
        (link: { icon: string }) => link.icon === 'externalLink',
      );
      // Auto exposure: only `api` is public; `worker` stays internal.
      expect(webLinks).toEqual([
        {
          title: 'Open api service',
          url: 'https://161.97.177.77/apps/orders/api/',
          icon: 'externalLink',
        },
      ]);
      const workflow = await readFile(
        path.join(outputRoot, 'orders/app/.github/workflows/ci.yaml'),
        'utf8',
      );
      expect(workflow).toContain('DOCKERHUB_NAMESPACE: ledoanmanh');
      expect(workflow).toContain('secrets.DOCKERHUB_USERNAME');
      expect(workflow).toContain('secrets.DOCKERHUB_TOKEN');
      expect(workflow).toContain("vars.IMAGE_CI_ENABLED == 'true'");
      expect(workflow).toContain('${{ github.sha }}');
      expect(workflow).toContain('services/${{ matrix.service }}/Dockerfile');
      expect(workflow).toContain('SOURCE_SHA=${{ github.sha }}');
      expect(workflow).not.toContain(':latest');
      const workflowDocument = YAML.parse(workflow);
      expect(workflowDocument.permissions).toEqual({
        contents: 'read',
        'id-token': 'write',
      });
      expect(workflow).toContain('ACTIONS_ID_TOKEN_REQUEST_URL');
      expect(workflow).toContain('/api/gitops-updater/v1/images');
      expect(workflowDocument.on).toMatchObject({
        push: { branches: ['main'] },
        workflow_dispatch: null,
      });
      expect(workflowDocument.jobs.build.strategy['fail-fast']).toBe(false);
      await expect(
        readFile(
          path.join(outputRoot, 'orders/app/services/api/package.json'),
          'utf8',
        ),
      ).resolves.toContain('"name": "orders-api"');
      await expect(
        readFile(
          path.join(outputRoot, 'billing/app/services/api/src/Main.java'),
          'utf8',
        ),
      ).resolves.toContain('public final class Main');
      await expect(
        readFile(
          path.join(
            outputRoot,
            'orders/gitops/apps/orders/services/worker/deployment.yaml',
          ),
          'utf8',
        ),
      ).resolves.toContain('namespace: demo-orders');
      await expect(
        readFile(
          path.join(
            outputRoot,
            'billing/gitops/apps/billing/services/api/deployment.yaml',
          ),
          'utf8',
        ),
      ).resolves.toContain('namespace: demo-billing');
    } finally {
      if (!preservedRoot) {
        await rm(outputRoot, { recursive: true, force: true });
      }
    }
  });
});
