const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { ConfigReader } = require('@backstage/config');
const { ScmIntegrations } = require('@backstage/integration');
const knexFactory = require('knex');

const {
  DatabaseTaskStore,
} = require('../../../node_modules/@backstage/plugin-scaffolder-backend/dist/scaffolder/tasks/DatabaseTaskStore.cjs.js');
const {
  NunjucksWorkflowRunner,
} = require('../../../node_modules/@backstage/plugin-scaffolder-backend/dist/scaffolder/tasks/NunjucksWorkflowRunner.cjs.js');
const {
  TaskManager,
} = require('../../../node_modules/@backstage/plugin-scaffolder-backend/dist/scaffolder/tasks/StorageTaskBroker.cjs.js');

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return this;
  },
};
const metrics = {
  createCounter() {
    return { add() {} };
  },
  createHistogram() {
    return { record() {} };
  },
};
const auth = {
  async getNoneCredentials() {
    return { principal: { type: 'none' } };
  },
};

describe('installed Scaffolder checkpoint recovery', () => {
  it('persists completed steps, skips them on retry, and resumes at Secrets', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scaffolder-recovery-'));
    const database = knexFactory({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    try {
      const store = await DatabaseTaskStore.create({
        database,
        recoverTasksEnabled: true,
      });
      const calls = {
        publish: 0,
        reserve: 0,
        secrets: 0,
        catalog: 0,
      };
      const sideEffects = {
        repositories: new Set(),
        gitopsPaths: new Set(),
        secretWrites: new Set(),
        catalogLocations: new Set(),
      };
      let failSecrets = true;
      const actions = new Map([
        [
          'fixture:publish',
          {
            id: 'fixture:publish',
            async handler(ctx) {
              calls.publish += 1;
              sideEffects.repositories.add('central/fixture-app');
              ctx.output('repoUrl', 'https://github.test/central/fixture-app');
            },
          },
        ],
        [
          'fixture:reserve',
          {
            id: 'fixture:reserve',
            async handler(ctx) {
              calls.reserve += 1;
              sideEffects.gitopsPaths.add('apps/fixture-app');
              ctx.output('gitopsPath', 'apps/fixture-app');
            },
          },
        ],
        [
          'fixture:secrets',
          {
            id: 'fixture:secrets',
            async handler(ctx) {
              calls.secrets += 1;
              if (failSecrets) throw new Error('fixture secrets denied');
              sideEffects.secretWrites.add('DOCKERHUB_TOKEN');
              ctx.output('imageCiEnabled', true);
            },
          },
        ],
        [
          'fixture:catalog',
          {
            id: 'fixture:catalog',
            async handler(ctx) {
              calls.catalog += 1;
              expect(ctx.input.repoUrl).toBe(
                'https://github.test/central/fixture-app',
              );
              sideEffects.catalogLocations.add(ctx.input.repoUrl);
              ctx.output('entityRef', 'component:default/fixture-app');
            },
          },
        ],
      ]);
      const config = new ConfigReader({
        scaffolder: { taskRecovery: { enabled: true } },
      });
      const runner = new NunjucksWorkflowRunner({
        actionRegistry: {
          async get(id) {
            const action = actions.get(id);
            if (!action) throw new Error(`Unknown fixture action ${id}`);
            return action;
          },
        },
        integrations: ScmIntegrations.fromConfig(config),
        logger,
        workingDirectory: tempDir,
        templateCapabilities: { filters: {}, globals: {} },
        config,
        metrics,
      });
      const spec = {
        apiVersion: 'scaffolder.backstage.io/v1beta3',
        EXPERIMENTAL_recovery: { EXPERIMENTAL_strategy: 'startOver' },
        parameters: {},
        steps: [
          { id: 'publish-app', name: 'Publish app', action: 'fixture:publish' },
          {
            id: 'reserve-gitops-path',
            name: 'Reserve GitOps',
            action: 'fixture:reserve',
          },
          {
            id: 'provision-actions-secrets',
            name: 'Provision Actions secrets',
            action: 'fixture:secrets',
          },
          {
            id: 'register',
            name: 'Register catalog',
            action: 'fixture:catalog',
            input: {
              repoUrl: '${{ steps["publish-app"].output.repoUrl }}',
            },
          },
        ],
        output: {
          repoUrl: '${{ steps["publish-app"].output.repoUrl }}',
          gitopsPath: '${{ steps["reserve-gitops-path"].output.gitopsPath }}',
          imageCiEnabled:
            '${{ steps["provision-actions-secrets"].output.imageCiEnabled }}',
          entityRef: '${{ steps["register"].output.entityRef }}',
        },
      };
      const { taskId } = await store.createTask({
        spec,
        secrets: { fixtureSecret: 'not-a-real-secret' },
        createdBy: 'user:default/fixture',
      });

      const runClaimedTask = async () => {
        const claimed = await store.claimTask();
        expect(claimed.id).toBe(taskId);
        const task = TaskManager.create(
          {
            taskId,
            spec: claimed.spec,
            secrets: claimed.secrets,
            createdBy: claimed.createdBy,
            state: claimed.state,
          },
          store,
          new AbortController().signal,
          logger,
          auth,
        );
        try {
          const result = await runner.execute(task);
          await task.complete('completed', { output: result.output });
          return result;
        } catch (error) {
          await task.complete('failed', {
            error: { name: error.name, message: error.message },
          });
          throw error;
        }
      };

      await expect(runClaimedTask()).rejects.toThrow('fixture secrets denied');
      expect(calls).toEqual({ publish: 1, reserve: 1, secrets: 1, catalog: 0 });
      expect(sideEffects.repositories.size).toBe(1);
      expect(sideEffects.gitopsPaths.size).toBe(1);
      expect(sideEffects.secretWrites.size).toBe(0);
      const failedTask = await store.getTask(taskId);
      expect(failedTask.status).toBe('failed');
      expect(failedTask.state.steps).toMatchObject({
        'publish-app': {
          status: 'completed',
          output: { repoUrl: 'https://github.test/central/fixture-app' },
        },
        'reserve-gitops-path': {
          status: 'completed',
          output: { gitopsPath: 'apps/fixture-app' },
        },
      });

      failSecrets = false;
      await store.retryTask({
        taskId,
        secrets: { fixtureSecret: 'not-a-real-secret' },
      });
      const result = await runClaimedTask();

      expect(calls).toEqual({ publish: 1, reserve: 1, secrets: 2, catalog: 1 });
      expect(sideEffects.repositories.size).toBe(1);
      expect(sideEffects.gitopsPaths.size).toBe(1);
      expect(sideEffects.secretWrites.size).toBe(1);
      expect(sideEffects.catalogLocations.size).toBe(1);
      expect(result.output).toEqual({
        repoUrl: 'https://github.test/central/fixture-app',
        gitopsPath: 'apps/fixture-app',
        imageCiEnabled: true,
        entityRef: 'component:default/fixture-app',
      });
      const completedTask = await store.getTask(taskId);
      expect(completedTask.status).toBe('completed');
      expect(completedTask.state.steps).toMatchObject({
        'publish-app': { status: 'completed' },
        'reserve-gitops-path': { status: 'completed' },
        'provision-actions-secrets': {
          status: 'completed',
          output: { imageCiEnabled: true },
        },
        register: {
          status: 'completed',
          output: { entityRef: 'component:default/fixture-app' },
        },
      });
      const { events } = await store.listEvents({ taskId });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'recovered',
          }),
          expect.objectContaining({
            body: expect.objectContaining({
              message: expect.stringContaining(
                'Skipping step publish-app because it was already completed',
              ),
            }),
          }),
          expect.objectContaining({
            body: expect.objectContaining({
              message: expect.stringContaining(
                'Skipping step reserve-gitops-path because it was already completed',
              ),
            }),
          }),
        ]),
      );
    } finally {
      await database.destroy();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
