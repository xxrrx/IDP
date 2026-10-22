import { ConfigReader } from '@backstage/config';
import { ScmIntegrations } from '@backstage/integration';
import { createFetchTemplateAction } from '@backstage/plugin-scaffolder-backend';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';

const templatePath = path.resolve(
  __dirname,
  '../../../examples/templates/monolithic/template.yaml',
);

describe('monolithic blueprint', () => {
  it('uses the guarded central owner and renders exactly one isolated app root', async () => {
    const descriptor = YAML.parse(await readFile(templatePath, 'utf8'));
    expect(descriptor.metadata.name).toBe('monolithic-docker');
    expect(descriptor.spec.parameters[0].properties).not.toHaveProperty(
      'githubOwner',
    );
    expect(
      descriptor.spec.steps.map((step: { action: string }) => step.action),
    ).toEqual([
      'portal:github:repo-target',
      'fetch:template',
      'publish:github',
      'portal:github:provision-monolithic-delivery',
      'portal:catalog:register',
    ]);
    expect(descriptor.spec.steps[2].input.sourcePath).toBe('./app');
    expect(descriptor.spec.steps[2].input.repoUrl).toContain(
      "steps['app-target'].output.repoUrl",
    );
    expect(descriptor.spec.steps[1].input.values.githubOwner).toContain(
      "steps['app-target'].output.repositoryOwner",
    );
    expect(descriptor.spec.output.text[0].content).toContain(
      "steps['provision-delivery'].output.imageRepository",
    );

    const workspacePath = await mkdtemp(path.join(os.tmpdir(), 'mono-render-'));
    try {
      const action = createFetchTemplateAction({
        integrations: ScmIntegrations.fromConfig(new ConfigReader({})),
        reader: {
          readTree: async () => {
            throw new Error('local render must not use URL reader');
          },
        } as never,
      });
      await action.handler({
        input: {
          url: './skeleton/app',
          targetPath: './app',
          values: {
            appName: 'orders-mono',
            description: 'Orders: one Node.js application',
            owner: 'group:default/platform',
            system: 'system:default/commerce',
            githubOwner: 'central-platform',
          },
        },
        workspacePath,
        templateInfo: { baseUrl: pathToFileURL(templatePath).href },
        task: { id: 'mono-render-test' },
        logger: new Proxy({}, { get: () => jest.fn() }),
        checkpoint: async ({ fn }: { fn: () => Promise<unknown> }) => fn(),
        output: () => undefined,
        createTemporaryDirectory: async () =>
          mkdtemp(path.join(os.tmpdir(), 'mono-fetch-')),
        getInitiatorCredentials: async () => ({ principal: { type: 'none' } }),
      } as never);
      const app = path.join(workspacePath, 'app');
      expect(await readdir(workspacePath)).toEqual(['app']);
      const catalog = YAML.parse(
        await readFile(path.join(app, 'catalog-info.yaml'), 'utf8'),
      );
      expect(catalog.metadata.name).toBe('orders-mono');
      expect(catalog.metadata.description).toBe(
        'Orders: one Node.js application',
      );
      expect(catalog.metadata.annotations['github.com/project-slug']).toBe(
        'central-platform/orders-mono',
      );
      expect(catalog.spec.owner).toBe('group:default/platform');
      expect(await readFile(path.join(app, '.template-root'), 'utf8')).toBe(
        'app\n',
      );
      const workflow = YAML.parse(
        await readFile(path.join(app, '.github/workflows/ci.yaml'), 'utf8'),
      );
      expect(workflow.on.push.branches).toEqual(['main']);
      expect(workflow.permissions).toEqual({ contents: 'read' });
      expect(workflow.jobs.build.if).toContain(
        "vars.IMAGE_CI_ENABLED == 'true'",
      );
      expect(workflow.jobs.build.if).toContain(
        "github.ref == 'refs/heads/main'",
      );
      const build = workflow.jobs.build.steps.find(
        (step: { id?: string }) => step.id === 'image',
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
      const deploy = workflow.jobs.deploy.steps.find(
        (step: { name?: string }) =>
          step.name === 'Deploy and verify version over pinned SSH',
      );
      expect(deploy.env.MONO_SSH_KNOWN_HOSTS).toBe(
        '${{ secrets.MONO_SSH_KNOWN_HOSTS }}',
      );
      expect(deploy.env.IMAGE_DIGEST).toBe('${{ needs.build.outputs.digest }}');
      expect(deploy.run).toContain('scripts/deploy-ssh.sh');
      expect(await readdir(app)).not.toContain('services');
      expect(await readdir(app)).not.toContain('gitops');
    } finally {
      await rm(workspacePath, { recursive: true, force: true });
    }
  });
});
