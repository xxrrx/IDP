import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Browser } from '@playwright/test';

// Live acceptance: a freshly onboarded Keycloak user signs in and creates one
// Monolithic and one Microservice app. Creates real GitHub/Docker Hub/GitOps
// resources, so it only runs with LIVE_FLOW_TEST=1 and explicit names.
const username = process.env.LIVE_FLOW_USER ?? '';
const passwordFile = process.env.LIVE_FLOW_PASSWORD_FILE ?? '';
const monoApp = process.env.LIVE_FLOW_MONO_APP ?? '';
const microApp = process.env.LIVE_FLOW_MICRO_APP ?? '';
const resultFile = process.env.LIVE_FLOW_RESULT_FILE ?? '';

test.use({ screenshot: 'off', trace: 'off', video: 'off' });
test.skip(process.env.LIVE_FLOW_TEST !== '1', 'Live flow test is opt-in');
test.setTimeout(10 * 60_000);

async function signIn(browser: Browser, baseURL: string) {
  const context = await browser.newContext({
    baseURL,
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  await page.goto('/');
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: /sign in/i }).click();
  const popup = await popupPromise;
  await popup.locator('#username').fill(username);
  await popup
    .locator('#password')
    .fill(readFileSync(resolve(passwordFile), 'utf8').trim());
  const closed = popup.waitForEvent('close');
  await popup.locator('#kc-login').click();
  await closed;
  await expect(
    page.getByRole('link', { name: 'Create' }).first(),
  ).toBeVisible();
  return { context, page };
}

test('new Keycloak user signs in and creates Monolithic and Microservice apps', async ({
  browser,
  baseURL,
}) => {
  if (
    !baseURL ||
    !username ||
    !passwordFile ||
    !monoApp ||
    (!microApp && process.env.LIVE_FLOW_SKIP_MICRO !== '1') ||
    !resultFile
  )
    throw new Error('LIVE_FLOW_* variables and PLAYWRIGHT_URL are required');
  const { context, page } = await signIn(browser, baseURL);
  const tokenRequest = page.waitForRequest(
    r =>
      r.url().includes('/api/') &&
      !!r.headers().authorization?.startsWith('Bearer '),
  );
  await page.goto('/create');
  const token = (await tokenRequest).headers().authorization!;
  const headers = { Authorization: token };

  const identity = await context.request.get(
    '/api/auth/oidc/refresh?optional&env=production',
    { headers: { 'X-Requested-With': 'XMLHttpRequest' } },
  );
  const userEntityRef = identity.ok()
    ? (await identity.json()).backstageIdentity?.identity?.userEntityRef
    : undefined;

  const runTask = async (
    templateRef: string,
    values: Record<string, unknown>,
  ) => {
    const create = await context.request.post('/api/scaffolder/v2/tasks', {
      headers,
      data: { templateRef, values },
    });
    expect(create.status(), await create.text()).toBe(201);
    const { id } = await create.json();
    let status = '';
    for (
      let i = 0;
      i < 240 && !['failed', 'completed', 'cancelled'].includes(status);
      i++
    ) {
      await new Promise(done => setTimeout(done, 2000));
      status = (
        await (
          await context.request.get(`/api/scaffolder/v2/tasks/${id}`, {
            headers,
          })
        ).json()
      ).status;
    }
    const events = (await (
      await context.request.get(
        `/api/scaffolder/v2/tasks/${id}/events?after=0`,
        { headers },
      )
    ).json()) as Array<{
      type: string;
      body: {
        stepId?: string;
        status?: string;
        message?: string;
        output?: unknown;
      };
    }>;
    const steps = events
      .filter(e => e.body.stepId && e.body.status)
      .map(e => `${e.body.stepId}:${e.body.status}`);
    const errors = events
      .filter(
        e =>
          e.body.status === 'failed' ||
          /error|fail/i.test(e.body.message ?? ''),
      )
      .map(
        e => `${e.body.stepId ?? '-'}: ${(e.body.message ?? '').slice(0, 400)}`,
      );
    const completion = events.find(e => e.type === 'completion');
    return {
      id,
      status,
      steps,
      errors: errors.slice(0, 8),
      output: completion?.body.output,
    };
  };

  const mono = await runTask('template:default/monolithic-docker', {
    appName: monoApp,
    description: 'Live onboarding flow test (Monolithic)',
    owner: 'group:default/backstage-users',
    system: 'system:default/examples',
    runtime: 'python',
  });
  const micro =
    process.env.LIVE_FLOW_SKIP_MICRO === '1'
      ? { status: 'completed', skipped: true }
      : await runTask('template:default/microservice-gitops', {
          appName: microApp,
          description: 'Live onboarding flow test (Microservice)',
          owner: 'group:default/backstage-users',
          system: 'system:default/examples',
          services: [
            {
              name: 'api',
              description: 'Public API',
              runtime: 'nodejs',
              exposure: 'auto',
            },
          ],
          environment: 'development',
        });
  writeFileSync(
    resultFile,
    JSON.stringify({ userEntityRef, mono, micro }, null, 2),
  );
  expect(mono.status).toBe('completed');
  expect(micro.status).toBe('completed');
});
