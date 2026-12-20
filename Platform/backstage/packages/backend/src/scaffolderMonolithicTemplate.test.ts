import { ConfigReader } from '@backstage/config';
import { ScmIntegrations } from '@backstage/integration';
import { createFetchTemplateAction } from '@backstage/plugin-scaffolder-backend';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';
import { createRenderMonolithicAppAction } from './scaffolderMonolithicApp';

const templatePath = path.resolve(
  __dirname,
  '../../../examples/templates/monolithic/template.yaml',
);

describe('monolithic blueprint', () => {
  it('uses the guarded central owner and exposes three runtimes', async () => {
    const descriptor = YAML.parse(await readFile(templatePath, 'utf8'));
    expect(descriptor.metadata.name).toBe('monolithic-docker');
    expect(descriptor.spec.parameters[0].properties).not.toHaveProperty(
      'githubOwner',
    );
    expect(descriptor.spec.parameters[0].properties.runtime.enum).toEqual([
      'nodejs',
      'python',
      'java',
    ]);
    expect(
      descriptor.spec.steps.map((step: { action: string }) => step.action),
    ).toEqual([
      'portal:github:repo-target',
      'portal:monolithic:allocate-host',
      'portal:monolithic:render-app',
      'publish:github',
      'portal:github:provision-monolithic-delivery',
      'portal:catalog:register',
    ]);
    expect(descriptor.spec.steps[3].input.sourcePath).toBe('./app');
    expect(descriptor.spec.steps[3].input.repoUrl).toContain(
      "steps['app-target'].output.repoUrl",
    );
    expect(descriptor.spec.steps[2].input.runtime).toBe(
      '${{ parameters.runtime }}',
    );
    expect(descriptor.spec.output.text[0].content).toContain(
      "steps['provision-delivery'].output.imageRepository",
    );
    expect(descriptor.spec.steps[1].input.repositoryName).toBe(
      '${{ parameters.appName }}',
    );
  });

  it.each(['nodejs', 'python', 'java'])(
    'renders one isolated %s app root with shared delivery files',
    async runtime => {
      const workspacePath = await mkdtemp(
        path.join(os.tmpdir(), 'mono-render-'),
      );
      try {
        const fetch = createFetchTemplateAction({
          integrations: ScmIntegrations.fromConfig(new ConfigReader({})),
          reader: {
            readTree: async () => {
              throw new Error('local render must not use URL reader');
            },
          } as never,
        });
        const action = createRenderMonolithicAppAction({
          githubOwner: 'central-platform',
          publicBaseUrl: 'https://161.97.177.77/',
          render: async ({ ctx, url, targetPath, values }) => {
            await fetch.handler({
              ...ctx,
              input: { url, targetPath, values },
              output: () => undefined,
            });
          },
        });
        await action.handler({
          input: {
            appName: 'orders-mono',
            description: 'Orders: one application',
            owner: 'group:default/platform',
            system: 'system:default/commerce',
            runtime,
          },
          workspacePath,
          templateInfo: { baseUrl: pathToFileURL(templatePath).href },
          task: { id: 'mono-render-test' },
          logger: new Proxy({}, { get: () => jest.fn() }),
          checkpoint: async ({ fn }: { fn: () => Promise<unknown> }) => fn(),
          output: () => undefined,
          createTemporaryDirectory: async () =>
            mkdtemp(path.join(os.tmpdir(), 'mono-fetch-')),
          getInitiatorCredentials: async () => ({
            principal: { type: 'none' },
          }),
        } as never);
        const app = path.join(workspacePath, 'app');
        expect(await readdir(workspacePath)).toEqual(['app']);
        const catalog = YAML.parse(
          await readFile(path.join(app, 'catalog-info.yaml'), 'utf8'),
        );
        expect(catalog.metadata.name).toBe('orders-mono');
        expect(catalog.metadata.description).toBe('Orders: one application');
        expect(catalog.metadata.annotations['github.com/project-slug']).toBe(
          'central-platform/orders-mono',
        );
        expect(catalog.spec.owner).toBe('group:default/platform');
        expect(catalog.metadata.links[0]).toEqual({
          title: 'Open application',
          url: 'https://161.97.177.77/mono/orders-mono/',
          icon: 'externalLink',
        });
        expect(await readFile(path.join(app, '.template-root'), 'utf8')).toBe(
          'app\n',
        );
        const workflow = YAML.parse(
          await readFile(path.join(app, '.github/workflows/ci.yaml'), 'utf8'),
        );
        expect(workflow.on.push.branches).toEqual(['main']);
        expect(workflow.on.pull_request.branches).toEqual(['main']);
        expect(workflow.permissions).toEqual({ contents: 'read' });
        expect(workflow.jobs.test.steps[1].run).toContain(
          'docker build --target test',
        );
        expect(workflow.jobs.build.needs).toBe('test');
        expect(workflow.jobs.build.if).toContain(
          "vars.IMAGE_CI_ENABLED == 'true'",
        );
        expect(workflow.jobs.build.if).toContain(
          "github.ref == 'refs/heads/main'",
        );
        const build = workflow.jobs.build.steps.find(
          (step: { id?: string }) => step.id === 'image',
        );
        const existing = workflow.jobs.build.steps.find(
          (step: { id?: string }) => step.id === 'existing',
        );
        const release = workflow.jobs.build.steps.find(
          (step: { id?: string }) => step.id === 'release',
        );
        expect(workflow.jobs.build.outputs.digest).toBe(
          '${{ steps.release.outputs.digest }}',
        );
        expect(existing.run).toContain('/tags/${GITHUB_SHA}');
        expect(existing.run).toContain('exists=false');
        expect(build.if).toBe(
          "${{ steps.existing.outputs.exists == 'false' }}",
        );
        expect(release.env.EXISTING_DIGEST).toBe(
          '${{ steps.existing.outputs.digest }}',
        );
        expect(
          workflow.jobs.build.steps.some(
            (step: { uses?: string }) =>
              step.uses === 'docker/setup-buildx-action@v3',
          ),
        ).toBe(true);
        expect(build.with.tags).toBe(
          'docker.io/${{ secrets.DOCKERHUB_USERNAME }}/orders-mono:${{ github.sha }}',
        );
        expect(build.with['build-args']).toContain(
          'SOURCE_SHA=${{ github.sha }}',
        );
        expect(workflow.concurrency['cancel-in-progress']).toBe(false);
        expect(workflow.jobs.deploy.needs).toBe('build');
        const staleGuard = workflow.jobs.deploy.steps.find(
          (step: { name?: string }) =>
            step.name === 'Refuse a stale main release',
        );
        expect(staleGuard.run).toContain(
          'git ls-remote origin refs/heads/main',
        );
        expect(staleGuard.run).toContain('"$current_main" == "$GITHUB_SHA"');
        const deploy = workflow.jobs.deploy.steps.find(
          (step: { name?: string }) =>
            step.name === 'Deploy and verify version over pinned SSH',
        );
        expect(deploy.env.MONO_SSH_KNOWN_HOSTS).toBe(
          '${{ secrets.MONO_SSH_KNOWN_HOSTS }}',
        );
        expect(deploy.env.IMAGE_DIGEST).toBe(
          '${{ needs.build.outputs.digest }}',
        );
        expect(deploy.run).toContain('scripts/deploy-ssh.sh');
        const rootFiles = await readdir(app);
        expect(rootFiles).not.toContain('services');
        expect(rootFiles).not.toContain('gitops');
        expect(rootFiles).toContain('Dockerfile');
        expect(rootFiles.includes('package.json')).toBe(runtime === 'nodejs');
        expect(rootFiles.includes('tests')).toBe(runtime === 'python');
        expect(rootFiles.includes('test')).toBe(runtime !== 'python');
        const dockerfile = await readFile(path.join(app, 'Dockerfile'), 'utf8');
        expect(dockerfile).toContain('APP_NAME=orders-mono');
        expect(dockerfile).toContain('METRICS_PORT=9090');
        expect(dockerfile).toContain('EXPOSE 8080 9090');
        const metricsSource: Record<string, string> = {
          java: 'src/Telemetry.java',
          python: 'src/server.py',
          nodejs: 'src/server.js',
        };
        expect(
          await readFile(path.join(app, metricsSource[runtime]), 'utf8'),
        ).toContain('http_requests_total');
      } finally {
        await rm(workspacePath, { recursive: true, force: true });
      }
    },
  );

  it('rejects an unexpected runtime before reading a template path', async () => {
    const render = jest.fn();
    const action = createRenderMonolithicAppAction({
      githubOwner: 'central-platform',
      render,
    });
    await expect(
      action.handler({
        input: {
          appName: 'orders-mono',
          description: 'Orders application',
          owner: 'group:default/platform',
          system: 'system:default/commerce',
          runtime: '../microservice',
        },
      } as never),
    ).rejects.toThrow('Unsupported Monolithic runtime');
    expect(render).not.toHaveBeenCalled();
  });

  it.each([
    { owner: 'group:platform' },
    { owner: 'group:default/platform\n' },
    { system: 'system:commerce' },
    { system: 'system:default/commerce\n' },
    { system: 'system:default/commerce\n---\nkind: User' },
    { system: 'system:default/commerce # injected comment' },
  ])(
    'rejects invalid entity refs before rendering any files',
    async invalid => {
      const render = jest.fn();
      const action = createRenderMonolithicAppAction({
        githubOwner: 'central-platform',
        render,
      });
      await expect(
        action.handler({
          input: {
            appName: 'orders-mono',
            description: 'Orders application',
            owner: 'group:default/platform',
            system: 'system:default/commerce',
            runtime: 'nodejs',
            ...invalid,
          },
        } as never),
      ).rejects.toThrow('fully qualified catalog entity refs');
      expect(render).not.toHaveBeenCalled();
    },
  );

  it('cleans a failed runtime render so the same workspace can retry', async () => {
    const workspacePath = await mkdtemp(path.join(os.tmpdir(), 'mono-retry-'));
    let failRuntime = true;
    const render = jest.fn(async ({ url, targetPath }) => {
      const target = path.resolve(workspacePath, targetPath);
      await mkdir(target, { recursive: true });
      if (url.endsWith('/python') && failRuntime) {
        throw new Error('controlled runtime render failure');
      }
      await writeFile(
        path.join(
          target,
          url.endsWith('/app') ? '.template-root' : 'Dockerfile',
        ),
        'fixture',
      );
    });
    const action = createRenderMonolithicAppAction({
      githubOwner: 'central-platform',
      render,
    });
    const context = {
      workspacePath,
      input: {
        appName: 'orders-mono',
        description: 'Orders application',
        owner: 'group:default/platform',
        system: 'system:default/commerce',
        runtime: 'python',
      },
      output: jest.fn(),
    };
    try {
      await expect(action.handler(context as never)).rejects.toThrow(
        'controlled runtime render failure',
      );
      expect(await readdir(workspacePath)).toEqual([]);
      failRuntime = false;
      await action.handler(context as never);
      expect(await readdir(workspacePath)).toEqual(['app']);
      expect(await readdir(path.join(workspacePath, 'app'))).toEqual([
        '.template-root',
        'Dockerfile',
      ]);
    } finally {
      await rm(workspacePath, { recursive: true, force: true });
    }
  });
});
