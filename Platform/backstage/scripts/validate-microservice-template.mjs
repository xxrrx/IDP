import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import YAML from 'yaml';

const require = createRequire(import.meta.url);
const { ConfigReader } = require('@backstage/config');
const { ScmIntegrations } = require('@backstage/integration');
const {
  createFetchTemplateAction,
} = require('@backstage/plugin-scaffolder-backend');
const {
  templateEntityV1beta3Validator,
} = require('@backstage/plugin-scaffolder-common');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const templatePath = path.join(
  root,
  'examples/templates/microservice/template.yaml',
);
const descriptor = YAML.parse(await readFile(templatePath, 'utf8'));
assert.equal(await templateEntityV1beta3Validator.check(descriptor), true);
assert.equal(descriptor.metadata.name, 'microservice-gitops');

const properties = {};
const required = [];
for (const group of descriptor.spec.parameters) {
  Object.assign(properties, group.properties);
  required.push(...group.required);
}
assert(!('repoUrl' in properties), 'wizard must not accept a repository URL');
assert(!('githubOwner' in properties), 'wizard must not accept a GitHub owner');
assert.deepEqual(properties.runtime.enum, ['nodejs', 'python', 'java']);

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
const validInput = {
  name: 'orders-api',
  description: 'Orders: "safe"\nowner: attacker remains description text',
  owner: 'group:default/backstage-users',
  system: 'system:default/examples',
  runtime: 'nodejs',
  imageRepository: 'example-team/orders-api',
  namespace: 'demo-orders-api',
  environment: 'development',
  argocdUrl: 'https://argocd.internal.example',
};
assert(validate(validInput), JSON.stringify(validate.errors));
const invalidCases = [
  ['uppercase service name', { ...validInput, name: 'Orders' }],
  ['malformed owner ref', { ...validInput, owner: 'user:default/alice' }],
  ['malformed image', { ...validInput, imageRepository: 'Orders:latest' }],
  [
    'namespace outside demo boundary',
    { ...validInput, namespace: 'production' },
  ],
  ['unsupported environment', { ...validInput, environment: 'qa' }],
  ['unsupported runtime', { ...validInput, runtime: 'ruby' }],
  ['runtime path traversal', { ...validInput, runtime: '../gitops' }],
  ['non-HTTPS Argo URL', { ...validInput, argocdUrl: 'http://argocd.local' }],
  ['injected GitHub owner', { ...validInput, githubOwner: 'attacker' }],
];
for (const [label, input] of invalidCases) {
  assert.equal(validate(input), false, `${label} unexpectedly passed`);
}

const steps = Object.fromEntries(
  descriptor.spec.steps.map(step => [step.id, step]),
);
assert.equal(steps['app-target'].action, 'portal:github:repo-target');
assert.equal(steps['gitops-target'].action, 'portal:github:repo-target');
assert.equal(steps['app-target'].input.catalogOwner, '${{ parameters.owner }}');
assert.equal(
  steps['gitops-target'].input.catalogOwner,
  '${{ parameters.owner }}',
);
for (const runtime of properties.runtime.enum) {
  const step = steps[`render-${runtime}`];
  assert.equal(step.action, 'fetch:template');
  assert.equal(step.if, `\${{ parameters.runtime === '${runtime}' }}`);
  assert.equal(step.input.url, `./skeleton/${runtime}`);
  assert.equal(step.input.targetPath, './app');
}
assert.equal(steps['render-gitops'].input.url, './skeleton/gitops');
assert.equal(steps['render-gitops'].input.targetPath, './gitops');
assert.equal(steps['publish-app'].action, 'publish:github');
assert.equal(steps['publish-app'].input.sourcePath, './app');
assert.equal(steps['publish-gitops'].action, 'publish:github');
assert.equal(steps['publish-gitops'].input.sourcePath, './gitops');
assert.equal(steps.register.action, 'catalog:register');

const githubTypes = await readFile(
  path.join(
    root,
    'node_modules/@backstage/plugin-scaffolder-backend-module-github/dist/index.d.ts',
  ),
  'utf8',
);
assert.match(githubTypes, /sourcePath\?: string/);
assert.match(githubTypes, /remoteUrl: string/);
assert.match(githubTypes, /repoContentsUrl: string/);

const outputRoot = process.env.MICRO_RENDER_OUTPUT
  ? path.resolve(process.env.MICRO_RENDER_OUTPUT)
  : await mkdtemp(path.join(os.tmpdir(), 'microservice-template-'));
const keepOutput = Boolean(process.env.MICRO_RENDER_OUTPUT);
if (keepOutput) await mkdir(outputRoot, { recursive: true });

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...(await walk(absolute)));
    else paths.push(absolute);
  }
  return paths;
}

const expectedAppFiles = {
  nodejs: [
    '.dockerignore',
    '.github/workflows/structure-check.yaml',
    '.template-root',
    'Dockerfile',
    'README.md',
    'catalog-info.yaml',
    'package.json',
    'src/server.js',
    'test/server.test.js',
  ],
  python: [
    '.dockerignore',
    '.github/workflows/structure-check.yaml',
    '.template-root',
    'Dockerfile',
    'README.md',
    'catalog-info.yaml',
    'src/server.py',
    'tests/test_server.py',
  ],
  java: [
    '.dockerignore',
    '.github/workflows/structure-check.yaml',
    '.template-root',
    'Dockerfile',
    'README.md',
    'catalog-info.yaml',
    'src/Main.java',
    'test/HealthTest.java',
  ],
};
const expectedGitopsFiles = [
  '.template-root',
  'README.md',
  'catalog-info.yaml',
  'deployment.yaml',
  'kustomization.yaml',
  'service.yaml',
];

try {
  const action = createFetchTemplateAction({
    integrations: ScmIntegrations.fromConfig(new ConfigReader({})),
    reader: {
      readTree: async () => {
        throw new Error('local rendering must not call URL reader');
      },
    },
  });
  const logger = new Proxy({}, { get: () => () => undefined });
  for (const runtime of properties.runtime.enum) {
    const workspace = path.join(outputRoot, runtime);
    await mkdir(workspace, { recursive: true });
    const values = {
      ...validInput,
      runtime,
      githubOwner: 'central-platform',
      appRepo: validInput.name,
      gitopsRepo: `${validInput.name}-gitops`,
    };
    for (const [sourceRoot, targetRoot] of [
      [runtime, 'app'],
      ['gitops', 'gitops'],
    ]) {
      await action.handler({
        input: {
          url: `./skeleton/${sourceRoot}`,
          targetPath: `./${targetRoot}`,
          values,
        },
        workspacePath: workspace,
        templateInfo: { baseUrl: `file://${templatePath}` },
        logger,
        task: { id: `local-render-${runtime}` },
        checkpoint: async ({ fn }) => fn(),
        output: () => undefined,
        createTemporaryDirectory: async () =>
          mkdtemp(path.join(os.tmpdir(), 'fetch-template-')),
        getInitiatorCredentials: async () => ({ principal: { type: 'none' } }),
      });
    }
    const files = {};
    for (const targetRoot of ['app', 'gitops']) {
      const directory = path.join(workspace, targetRoot);
      files[targetRoot] = (await walk(directory))
        .map(file => path.relative(directory, file))
        .sort();
      assert.deepEqual(
        files[targetRoot],
        targetRoot === 'app' ? expectedAppFiles[runtime] : expectedGitopsFiles,
      );
      assert.equal(
        (await readFile(path.join(directory, '.template-root'), 'utf8')).trim(),
        targetRoot,
      );
    }
    const appCatalog = YAML.parse(
      await readFile(path.join(workspace, 'app/catalog-info.yaml'), 'utf8'),
    );
    const gitopsCatalog = YAML.parse(
      await readFile(path.join(workspace, 'gitops/catalog-info.yaml'), 'utf8'),
    );
    assert.equal(appCatalog.spec.owner, validInput.owner);
    assert.equal(appCatalog.metadata.description, validInput.description);
    assert.equal(gitopsCatalog.spec.owner, validInput.owner);
    assert.equal(
      appCatalog.metadata.annotations['github.com/project-slug'],
      'central-platform/orders-api',
    );
    assert.equal(
      gitopsCatalog.metadata.annotations['github.com/project-slug'],
      'central-platform/orders-api-gitops',
    );
    const deployment = YAML.parse(
      await readFile(path.join(workspace, 'gitops/deployment.yaml'), 'utf8'),
    );
    const service = YAML.parse(
      await readFile(path.join(workspace, 'gitops/service.yaml'), 'utf8'),
    );
    const kustomization = YAML.parse(
      await readFile(path.join(workspace, 'gitops/kustomization.yaml'), 'utf8'),
    );
    assert.equal(deployment.metadata.namespace, validInput.namespace);
    assert.equal(service.metadata.namespace, validInput.namespace);
    assert.equal(
      deployment.spec.selector.matchLabels['app.kubernetes.io/name'],
      service.spec.selector['app.kubernetes.io/name'],
    );
    const container = deployment.spec.template.spec.containers[0];
    assert.equal(
      container.image,
      `docker.io/${validInput.imageRepository}:bootstrap`,
    );
    assert.equal(container.ports[0].containerPort, 8080);
    assert.equal(service.spec.ports[0].targetPort, 'http');
    assert.equal(container.readinessProbe.httpGet.path, '/health');
    assert.equal(container.livenessProbe.httpGet.path, '/health');
    assert(
      container.resources.requests.cpu && container.resources.limits.memory,
    );
    assert.deepEqual(kustomization.resources, [
      'deployment.yaml',
      'service.yaml',
    ]);
    console.log(`${runtime}: app ${files.app.join(', ')}`);
    console.log(`${runtime}: gitops ${files.gitops.join(', ')}`);
  }
  console.log('descriptor: templateEntityV1beta3Validator passed');
  console.log(`invalid inputs: rejected (${invalidCases.length} cases)`);
  console.log(
    'fetch:template isolation, ownership and manifest contract: passed',
  );
  if (keepOutput) console.log(`rendered workspaces: ${outputRoot}`);
} finally {
  if (!keepOutput) await rm(outputRoot, { recursive: true, force: true });
}
