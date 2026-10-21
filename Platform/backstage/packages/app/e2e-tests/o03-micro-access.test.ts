import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
} from '@playwright/test';

const appName = 'k05-rbac-1019a';
const entityRef = `component:default/${appName}`;
const credentialPaths = ['a', 'b'].map(name =>
  resolve(process.cwd(), `../.secrets/k05-user-${name}-password`),
);
const privateEnvPath = resolve(process.cwd(), '../.env');

function privateEnv() {
  return Object.fromEntries(
    readFileSync(resolve(process.cwd(), '../.env'), 'utf8')
      .split(/\r?\n/)
      .filter(
        line => line && !line.trimStart().startsWith('#') && line.includes('='),
      )
      .map(line => {
        const separator = line.indexOf('=');
        return [
          line.slice(0, separator),
          line.slice(separator + 1).replace(/^['"]|['"]$/g, ''),
        ];
      }),
  );
}

async function githubRepositoryStatus(repositoryName: string) {
  const env = privateEnv();
  const response = await fetch(
    `https://api.github.com/repos/${env.GITHUB_CENTRAL_OWNER}/${repositoryName}`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      },
    },
  );
  return response.status;
}

async function githubJson(path: string) {
  const env = privateEnv();
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    },
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<unknown>;
}

async function publicationSnapshot() {
  const env = privateEnv();
  const repository = await githubJson(
    `/repos/${env.GITHUB_CENTRAL_OWNER}/${appName}`,
  );
  const defaultBranch = String(
    (repository as { default_branch?: string }).default_branch,
  );
  const [appRef, gitopsPath] = await Promise.all([
    githubJson(
      `/repos/${env.GITHUB_CENTRAL_OWNER}/${appName}/git/ref/heads/${defaultBranch}`,
    ),
    githubJson(
      `/repos/${env.GITHUB_CENTRAL_OWNER}/${env.GITHUB_SHARED_GITOPS_REPOSITORY}/contents/apps/${appName}?ref=${env.GITHUB_SHARED_GITOPS_BRANCH}`,
    ),
  ]);
  const appObject = (appRef as { object?: { sha?: string } }).object;
  const gitopsEntries = gitopsPath as Array<{
    name: string;
    type: string;
    sha: string;
  }>;
  return {
    appHead: appObject?.sha,
    gitopsPathEntries: gitopsEntries
      .map(({ name, type, sha }) => ({ name, type, sha }))
      .sort((left, right) => left.name.localeCompare(right.name)),
  };
}

async function registryProjects(context: BrowserContext, token: string) {
  const response = await context.request.get('/api/ai-ops/projects', {
    headers: { Authorization: token },
  });
  expect(response.status()).toBe(200);
  const body = (await response.json()) as {
    projects: Array<{ appName: string; taskId: string }>;
  };
  return body.projects;
}

test.use({ screenshot: 'off', trace: 'off', video: 'off' });
test.skip(
  !credentialPaths.every(existsSync) || !existsSync(privateEnvPath),
  'Requires the local O03 user A/B and GitHub credential fixtures',
);

async function signedInContext(
  browser: Browser,
  baseURL: string,
  name: 'a' | 'b',
) {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  const password = readFileSync(
    resolve(process.cwd(), `../.secrets/k05-user-${name}-password`),
    'utf8',
  ).trim();

  await page.goto('/');
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: /sign in/i }).click();
  const popup = await popupPromise;
  await popup.locator('#username').fill(`k05-user-${name}`);
  await popup.locator('#password').fill(password);
  const closed = popup.waitForEvent('close');
  await popup.locator('#kc-login').click();
  await closed;
  await expect(
    page.getByRole('link', { name: 'Create' }).first(),
  ).toBeVisible();

  const requestPromise = page.waitForRequest(request => {
    const path = new URL(request.url()).pathname;
    return (
      path.includes('/api/catalog/entities/by-name/') &&
      request.headers().authorization?.startsWith('Bearer ')
    );
  });
  await page.goto(`/catalog/default/component/${appName}`);
  const request = await requestPromise;
  const token = request.headers().authorization;
  if (!token) throw new Error('Catalog request did not carry a portal token');
  return { context, token };
}

async function directApiStatus(context: BrowserContext, token: string) {
  const headers = { Authorization: token };
  const catalog = await context.request.get(
    `/api/catalog/entities/by-name/component/default/${appName}`,
    { headers },
  );
  const kubernetes = await context.request.post(
    '/api/kubernetes/resources/workloads/query',
    { headers, data: { entityRef } },
  );
  return { catalog: catalog.status(), kubernetes: kubernetes.status() };
}

async function waitForTaskTerminalState(
  context: BrowserContext,
  token: string,
  taskId: string,
) {
  const headers = { Authorization: token };
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await context.request.get(
      `/api/scaffolder/v2/tasks/${taskId}`,
      { headers },
    );
    expect(response.status()).toBe(200);
    const task = (await response.json()) as {
      status: string;
      steps?: Record<string, { status?: string }>;
    };
    if (['failed', 'completed', 'cancelled'].includes(task.status)) return task;
    await new Promise(delayResolve => setTimeout(delayResolve, 500));
  }
  throw new Error(`Scaffolder task ${taskId} did not reach a terminal state`);
}

test('O03 direct APIs isolate the app owner from an unrelated user', async ({
  browser,
  baseURL,
}) => {
  if (!baseURL) throw new Error('PLAYWRIGHT_URL is required');
  const creator = await signedInContext(browser, baseURL, 'a');
  const unrelated = await signedInContext(browser, baseURL, 'b');
  try {
    const creatorStatus = await directApiStatus(creator.context, creator.token);
    const unrelatedStatus = await directApiStatus(
      unrelated.context,
      unrelated.token,
    );
    expect(creatorStatus).toEqual({ catalog: 200, kubernetes: 200 });
    expect(unrelatedStatus.catalog).toBe(404);
    expect([400, 403, 404]).toContain(unrelatedStatus.kubernetes);
  } finally {
    await Promise.all([creator.context.close(), unrelated.context.close()]);
  }
});

test('O03 direct task rejects a catalog owner outside the actor memberships before publish', async ({
  browser,
  baseURL,
}) => {
  if (!baseURL) throw new Error('PLAYWRIGHT_URL is required');
  const creator = await signedInContext(browser, baseURL, 'a');
  try {
    const fixtureAppName = `o03-owner-${Date.now().toString(36)}`;
    expect(await githubRepositoryStatus(fixtureAppName)).toBe(404);
    const headers = { Authorization: creator.token };
    const create = await creator.context.request.post(
      '/api/scaffolder/v2/tasks',
      {
        headers,
        data: {
          templateRef: 'template:default/microservice-gitops',
          values: {
            appName: fixtureAppName,
            description: 'O03 controlled wrong-owner direct request fixture',
            owner: 'group:default/guests',
            system: 'system:default/examples',
            services: [
              {
                name: 'api',
                description: 'Controlled API fixture',
                runtime: 'nodejs',
                exposure: 'auto',
              },
            ],
            environment: 'development',
          },
        },
      },
    );
    expect(create.status()).toBe(201);
    const { id: taskId } = (await create.json()) as { id: string };
    const task = await waitForTaskTerminalState(
      creator.context,
      creator.token,
      taskId,
    );
    expect(task.status).toBe('failed');
    const eventsResponse = await creator.context.request.get(
      `/api/scaffolder/v2/tasks/${taskId}/events?after=0`,
      { headers },
    );
    expect(eventsResponse.status()).toBe(200);
    const events = (await eventsResponse.json()) as Array<{
      body: { stepId?: string; status?: string; message?: string };
    }>;
    expect(
      events.some(
        event =>
          event.body.stepId === 'app-target' && event.body.status === 'failed',
      ),
    ).toBe(true);
    expect(
      events.some(event =>
        event.body.message?.includes('not a member of the owner group'),
      ),
    ).toBe(true);
    for (const stepId of [
      'render-app',
      'render-gitops',
      'publish-app',
      'reserve-gitops-path',
      'provision-actions-secrets',
      'register',
    ]) {
      expect(
        events.some(
          event =>
            event.body.stepId === stepId && event.body.status === 'skipped',
        ),
      ).toBe(true);
    }
    expect(await githubRepositoryStatus(fixtureAppName)).toBe(404);
  } finally {
    await creator.context.close();
  }
});

test('O03 unrelated user cannot mutate another creator project through a direct task', async ({
  browser,
  baseURL,
}) => {
  if (!baseURL) throw new Error('PLAYWRIGHT_URL is required');
  const creator = await signedInContext(browser, baseURL, 'a');
  const unrelated = await signedInContext(browser, baseURL, 'b');
  try {
    const beforePublication = await publicationSnapshot();
    const beforeCreatorProjects = await registryProjects(
      creator.context,
      creator.token,
    );
    const beforeUnrelatedProjects = await registryProjects(
      unrelated.context,
      unrelated.token,
    );
    expect(
      beforeCreatorProjects.filter(project => project.appName === appName),
    ).toHaveLength(1);
    expect(
      beforeUnrelatedProjects.filter(project => project.appName === appName),
    ).toHaveLength(0);

    const headers = { Authorization: unrelated.token };
    const create = await unrelated.context.request.post(
      '/api/scaffolder/v2/tasks',
      {
        headers,
        data: {
          templateRef: 'template:default/microservice-gitops',
          values: {
            appName,
            description: 'O03 controlled unauthorized mutation fixture',
            owner: 'group:default/backstage-users',
            system: 'system:default/examples',
            services: [
              {
                name: 'api',
                description: 'Controlled API fixture',
                runtime: 'nodejs',
                exposure: 'auto',
              },
            ],
            environment: 'development',
          },
        },
      },
    );
    expect(create.status()).toBe(201);
    const { id: taskId } = (await create.json()) as { id: string };
    const task = await waitForTaskTerminalState(
      unrelated.context,
      unrelated.token,
      taskId,
    );
    expect(task.status).toBe('failed');

    const eventsResponse = await unrelated.context.request.get(
      `/api/scaffolder/v2/tasks/${taskId}/events?after=0`,
      { headers },
    );
    expect(eventsResponse.status()).toBe(200);
    const events = (await eventsResponse.json()) as Array<{
      body: { stepId?: string; status?: string; message?: string };
    }>;
    expect(
      events.some(
        event =>
          event.body.stepId === 'app-target' && event.body.status === 'failed',
      ),
    ).toBe(true);
    expect(
      events.some(event =>
        event.body.message?.includes('belongs to another application request'),
      ),
    ).toBe(true);
    for (const stepId of [
      'render-app',
      'render-gitops',
      'publish-app',
      'reserve-gitops-path',
      'provision-actions-secrets',
      'register',
    ]) {
      expect(
        events.some(
          event =>
            event.body.stepId === stepId && event.body.status === 'skipped',
        ),
      ).toBe(true);
    }

    expect(await publicationSnapshot()).toEqual(beforePublication);
    expect(await registryProjects(creator.context, creator.token)).toEqual(
      beforeCreatorProjects,
    );
    expect(await registryProjects(unrelated.context, unrelated.token)).toEqual(
      beforeUnrelatedProjects,
    );
  } finally {
    await Promise.all([creator.context.close(), unrelated.context.close()]);
  }
});
