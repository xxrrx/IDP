import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import YAML from 'yaml';
import { templateEntityV1beta3Validator } from '@backstage/plugin-scaffolder-common';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const templatePath = path.join(
  root,
  'examples/templates/microservice/template.yaml',
);
const descriptor = YAML.parse(await readFile(templatePath, 'utf8'));
assert.equal(await templateEntityV1beta3Validator.check(descriptor), true);

const properties = {};
const required = [];
for (const group of descriptor.spec.parameters) {
  Object.assign(properties, group.properties);
  required.push(...group.required);
}
for (const forbidden of [
  'repoUrl',
  'githubOwner',
  'namespace',
  'imageRepository',
  'sharedGitopsRepo',
]) {
  assert(!(forbidden in properties), `wizard must not accept ${forbidden}`);
}
assert.equal(properties.services.type, 'array');
assert.equal(properties.services.minItems, 1);
assert.deepEqual(properties.services.items.properties.runtime.enum, [
  'nodejs',
  'python',
  'java',
]);

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
const valid = {
  appName: 'orders',
  description: 'Orders application',
  owner: 'group:default/platform',
  system: 'system:default/commerce',
  services: [
    { name: 'api', description: 'HTTP API', runtime: 'nodejs' },
    { name: 'worker', description: 'Queue worker', runtime: 'python' },
  ],
  environment: 'development',
  argocdUrl: 'https://argocd.example.test',
};
assert(validate(valid), JSON.stringify(validate.errors));
for (const invalid of [
  { ...valid, services: [] },
  { ...valid, appName: '../orders' },
  {
    ...valid,
    services: [{ name: '../api', description: 'bad', runtime: 'java' }],
  },
  {
    ...valid,
    services: [{ name: 'api', description: 'bad', runtime: 'ruby' }],
  },
  { ...valid, githubOwner: 'attacker' },
])
  assert.equal(
    validate(invalid),
    false,
    `invalid input passed: ${JSON.stringify(invalid)}`,
  );

const steps = Object.fromEntries(
  descriptor.spec.steps.map(step => [step.id, step]),
);
assert.equal(steps['app-target'].action, 'portal:github:repo-target');
assert.equal(steps['render-app'].action, 'portal:microservice:render-app');
assert.equal(
  steps['render-gitops'].action,
  'portal:microservice:render-gitops',
);
for (const inputName of [
  'appName',
  'description',
  'owner',
  'system',
  'environment',
  'argocdUrl',
  'services',
  'targetPath',
]) {
  assert(
    inputName in steps['render-gitops'].input,
    `render-gitops is missing required input ${inputName}`,
  );
}
assert.equal(steps['publish-app'].input.sourcePath, './app');
assert(!descriptor.spec.steps.some(step => step.id === 'publish-gitops'));
const publishSteps = descriptor.spec.steps.filter(step =>
  String(step.action).startsWith('publish:'),
);
assert.equal(publishSteps.length, 1, 'template must publish exactly one repo');
assert.equal(publishSteps[0].id, 'publish-app');
assert.equal(
  steps['reserve-gitops-path'].action,
  'portal:microservice:reserve-gitops-path',
);
assert.deepEqual(steps['reserve-gitops-path'].input, {
  appName: '${{ parameters.appName }}',
  appRepositoryUrl: "${{ steps['publish-app'].output.remoteUrl }}",
  catalogOwner: '${{ parameters.owner }}',
  sourcePath: './gitops',
});
const stepOrder = descriptor.spec.steps.map(step => step.id);
assert(
  stepOrder.indexOf('publish-app') < stepOrder.indexOf('reserve-gitops-path') &&
    stepOrder.indexOf('reserve-gitops-path') < stepOrder.indexOf('register'),
  'publish, shared-path reservation and catalog registration order is invalid',
);
const outputText = JSON.stringify(descriptor.spec.output);
for (const outputName of [
  'repositoryUrl',
  'gitopsPath',
  'commitSha',
  'reservationState',
]) {
  assert(
    outputText.includes(`steps['reserve-gitops-path'].output.${outputName}`),
    `task output must expose shared GitOps ${outputName}`,
  );
}
assert(outputText.includes("steps['publish-app'].output.remoteUrl"));
assert(outputText.includes("steps['register'].output.entityRef"));

const appFiles = (
  await readdir(
    path.join(root, 'examples/templates/microservice/skeleton/app'),
    { recursive: true },
  )
).filter(entry => !String(entry).endsWith('/'));
assert(appFiles.includes('catalog-info.yaml'));
assert(appFiles.includes('.github/workflows/ci.yaml'));
assert(!appFiles.includes('.github/workflows/structure-check.yaml'));
const imageWorkflow = await readFile(
  path.join(
    root,
    'examples/templates/microservice/skeleton/app/.github/workflows/ci.yaml',
  ),
  'utf8',
);
for (const requiredText of [
  'push:',
  'branches: [main]',
  'workflow_dispatch:',
  'permissions:',
  'contents: read',
  'id-token: write',
  'secrets.DOCKERHUB_USERNAME',
  'secrets.DOCKERHUB_TOKEN',
  'vars.IMAGE_CI_ENABLED',
  'docker/build-push-action@v6',
  'github.sha',
  'steps.image.outputs.digest',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'GITOPS_UPDATER_URL',
]) {
  assert(imageWorkflow.includes(requiredText), `CI is missing ${requiredText}`);
}
assert(!imageWorkflow.includes(':latest'));
for (const runtime of properties.services.items.properties.runtime.enum) {
  const runtimeRoot = path.join(
    root,
    'examples/templates/microservice/skeleton',
    runtime,
  );
  const files = await readdir(runtimeRoot, { recursive: true });
  assert(files.includes('Dockerfile'));
  assert(!files.includes('catalog-info.yaml'));
  assert(!files.includes('.github/workflows/structure-check.yaml'));
}

console.log('descriptor and wizard schema: passed');
console.log('multi-service app skeleton isolation: passed');
console.log(
  'shared GitOps render is present without per-app GitOps publication',
);
