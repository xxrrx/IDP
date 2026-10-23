import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Browser } from '@playwright/test';

const privateEnvPath = resolve(process.cwd(), '../.env');
const userBPasswordPath = resolve(process.cwd(), '../.secrets/k05-user-b-password');
const pythonApp = 'mono-python-1022a';

function privateEnv() {
  return Object.fromEntries(
    readFileSync(privateEnvPath, 'utf8').split(/\r?\n/)
      .filter(line => line.includes('=') && !line.trimStart().startsWith('#'))
      .map(line => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1).replace(/^['"]|['"]$/g, '')];
      }),
  );
}

async function signIn(browser: Browser, baseURL: string, username: string, password: string) {
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto('/');
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: /sign in/i }).click();
  const popup = await popupPromise;
  await popup.locator('#username').fill(username);
  await popup.locator('#password').fill(password);
  const closed = popup.waitForEvent('close');
  await popup.locator('#kc-login').click();
  await closed;
  await expect(page.getByRole('link', { name: 'Create' }).first()).toBeVisible();
  return { context, page };
}

test.use({ screenshot: 'off', trace: 'off', video: 'off' });
test.skip(!existsSync(privateEnvPath) || !existsSync(userBPasswordPath),
  'Requires local Keycloak test identities');

test('O01 Monolithic portal shows live release and denies unrelated users', async ({ browser, baseURL }) => {
  if (!baseURL) throw new Error('PLAYWRIGHT_URL is required');
  const env = privateEnv();
  const admin = await signIn(browser, baseURL, env.KEYCLOAK_BACKSTAGE_USER, env.KEYCLOAK_BACKSTAGE_PASSWORD);
  try {
    await admin.page.goto(`/catalog/default/component/${pythonApp}/github-actions`);
    await expect(admin.page.getByText('Container: running · healthy')).toBeVisible();
    await expect(admin.page.getByText('Running source SHA: b081bf1c516ff2cedd70762391bc52dd04c14948')).toBeVisible();
    await expect(admin.page.getByText('Source SHA matches; compare the running image digest', { exact: false })).toBeVisible();
    await expect(admin.page.getByText('Running image digest: sha256:c2dba7446715a6b3c2b3c07e8c2e0d9fd255c8fdac4b6e4e58d27d0438e35c22')).toBeVisible();
    await expect(admin.page.getByText('Repository:')).toBeVisible();
    await expect(admin.page.getByRole('link', { name: 'docker.io/ledoanmanh/mono-python-1022a' })).toBeVisible();

    await admin.page.goto('/catalog/default/component/mono-live-1021a/github-actions');
    await expect(admin.page.getByText('Container: absent')).toBeVisible();

    await admin.page.goto(`/catalog/default/component/${pythonApp}/github-actions`);
    await expect(admin.page.getByText('Container: running · healthy')).toBeVisible();
    await admin.page.route(`**/api/ai-ops/projects/${pythonApp}/monolithic/status`, route =>
      route.fulfill({ status: 503, body: 'temporarily unavailable' }));
    await admin.page.getByRole('button', { name: /refresh docker status/i }).click();
    await expect(admin.page.getByRole('alert')).toContainText('Live Docker status is unavailable');

    const userB = await signIn(browser, baseURL, 'k05-user-b', readFileSync(userBPasswordPath, 'utf8').trim());
    try {
      const requestPromise = userB.page.waitForRequest(request =>
        request.url().includes('/api/catalog/entities/by-name/') &&
        request.headers().authorization?.startsWith('Bearer '));
      await userB.page.goto('/catalog/default/component/k05-rbac-1019a');
      const token = (await requestPromise).headers().authorization;
      const response = await userB.context.request.get(`/api/ai-ops/projects/${pythonApp}/monolithic/status`,
        { headers: { Authorization: token! } });
      expect(response.status()).toBe(403);
    } finally {
      await userB.context.close();
    }
  } finally {
    await admin.context.close();
  }
});

test('O03 unrelated user cannot resubmit an existing Monolithic application', async ({ browser, baseURL }) => {
  if (!baseURL) throw new Error('PLAYWRIGHT_URL is required');
  const env = privateEnv();
  const admin = await signIn(browser, baseURL, env.KEYCLOAK_BACKSTAGE_USER, env.KEYCLOAK_BACKSTAGE_PASSWORD);
  const userB = await signIn(browser, baseURL, 'k05-user-b', readFileSync(userBPasswordPath, 'utf8').trim());
  try {
    const adminRequest = admin.page.waitForRequest(request =>
      request.url().includes('/api/catalog/entities/by-name/') &&
      request.headers().authorization?.startsWith('Bearer '));
    await admin.page.goto(`/catalog/default/component/${pythonApp}`);
    const adminToken = (await adminRequest).headers().authorization!;
    const statusUrl = `/api/ai-ops/projects/${pythonApp}/monolithic/status`;
    const beforeResponse = await admin.context.request.get(statusUrl,
      { headers: { Authorization: adminToken } });
    expect(beforeResponse.status()).toBe(200);
    const before = await beforeResponse.json();

    const userRequest = userB.page.waitForRequest(request =>
      request.url().includes('/api/catalog/entities/by-name/') &&
      request.headers().authorization?.startsWith('Bearer '));
    await userB.page.goto('/catalog/default/component/k05-rbac-1019a');
    const userToken = (await userRequest).headers().authorization!;
    const create = await userB.context.request.post('/api/scaffolder/v2/tasks', {
      headers: { Authorization: userToken },
      data: {
        templateRef: 'template:default/monolithic-docker',
        values: {
          appName: pythonApp,
          description: 'O03 controlled unauthorized Monolithic resubmission',
          owner: 'group:default/backstage-users',
          system: 'system:default/examples',
          runtime: 'python',
        },
      },
    });
    expect(create.status()).toBe(201);
    const { id: taskId } = await create.json();
    let taskStatus = '';
    for (let attempt = 0; attempt < 30; attempt++) {
      const taskResponse = await userB.context.request.get(`/api/scaffolder/v2/tasks/${taskId}`,
        { headers: { Authorization: userToken } });
      expect(taskResponse.status()).toBe(200);
      taskStatus = (await taskResponse.json()).status;
      if (taskStatus === 'failed' || taskStatus === 'completed') break;
      await new Promise(done => setTimeout(done, 1000));
    }
    expect(taskStatus).toBe('failed');
    const eventsResponse = await userB.context.request.get(`/api/scaffolder/v2/tasks/${taskId}/events?after=0`,
      { headers: { Authorization: userToken } });
    expect(eventsResponse.status()).toBe(200);
    const events = await eventsResponse.json() as Array<{ body: { stepId?: string; status?: string; message?: string } }>;
    expect(events.some(event => event.body.stepId === 'app-target' && event.body.status === 'failed')).toBe(true);
    expect(events.some(event => event.body.message?.includes('belongs to another application request'))).toBe(true);
    expect(events.some(event => ['render-app', 'publish-app', 'provision-delivery', 'register']
      .includes(event.body.stepId ?? '') && event.body.status === 'completed')).toBe(false);

    const afterResponse = await admin.context.request.get(statusUrl,
      { headers: { Authorization: adminToken } });
    expect(afterResponse.status()).toBe(200);
    const after = await afterResponse.json();
    expect(after.state).toBe('running');
    expect(after.health).toBe('healthy');
    for (const field of ['sourceSha', 'imageId', 'imageDigest', 'startedAt'])
      expect(after[field]).toBe(before[field]);
  } finally {
    await userB.context.close();
    await admin.context.close();
  }
});
