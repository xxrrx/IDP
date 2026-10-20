import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

test.use({ screenshot: 'off', trace: 'off', video: 'off' });

function credential(name: 'a' | 'b') {
  const password = readFileSync(
    resolve(process.cwd(), `../.secrets/k05-user-${name}-password`),
    'utf8',
  ).trim();
  return { username: `k05-user-${name}`, password };
}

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

async function setUserEnabled(username: string, enabled: boolean) {
  const env = privateEnv();
  const form = new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: env.KEYCLOAK_ADMIN_USER,
    password: env.KEYCLOAK_ADMIN_PASSWORD,
  });
  const tokenResponse = await fetch(
    'http://127.0.0.1:8081/realms/master/protocol/openid-connect/token',
    { method: 'POST', body: form },
  );
  expect(tokenResponse.status).toBe(200);
  const token = (await tokenResponse.json()).access_token as string;
  const headers = { Authorization: `Bearer ${token}` };
  const lookup = await fetch(
    `http://127.0.0.1:8081/admin/realms/backstage/users?exact=true&username=${username}`,
    { headers },
  );
  const users = (await lookup.json()) as Array<Record<string, unknown>>;
  expect(users).toHaveLength(1);
  const user = users[0];
  const update = await fetch(
    `http://127.0.0.1:8081/admin/realms/backstage/users/${user.id}`,
    {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...user, enabled }),
    },
  );
  expect(update.status).toBe(204);
  if (!enabled) {
    const logout = await fetch(
      `http://127.0.0.1:8081/admin/realms/backstage/users/${user.id}/logout`,
      { method: 'POST', headers },
    );
    expect(logout.status).toBe(204);
  }
}

async function disposableUser(username: string, email: string | undefined) {
  const env = privateEnv();
  const password = randomBytes(24).toString('base64url');
  const form = new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: env.KEYCLOAK_ADMIN_USER,
    password: env.KEYCLOAK_ADMIN_PASSWORD,
  });
  const tokenResponse = await fetch(
    'http://127.0.0.1:8081/realms/master/protocol/openid-connect/token',
    { method: 'POST', body: form },
  );
  expect(tokenResponse.status).toBe(200);
  const token = (await tokenResponse.json()).access_token as string;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  const created = await fetch(
    'http://127.0.0.1:8081/admin/realms/backstage/users',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        username,
        email,
        enabled: true,
        emailVerified: Boolean(email),
        firstName: 'A02',
        lastName: 'Disposable',
        credentials: [{ type: 'password', value: password, temporary: false }],
      }),
    },
  );
  expect(created.status).toBe(201);
  const location = created.headers.get('location');
  if (!location)
    throw new Error('Keycloak did not return the created user location');
  return {
    credentials: { username, password },
    async remove() {
      const response = await fetch(location, { method: 'DELETE', headers });
      expect(response.status).toBe(204);
    },
  };
}

async function signIn(page: Page, user: ReturnType<typeof credential>) {
  await page.goto('/');
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: /sign in/i }).click();
  const popup = await popupPromise;
  await popup.locator('#username').fill(user.username);
  await popup.locator('#password').fill(user.password);
  const closed = popup.waitForEvent('close');
  await popup.locator('#kc-login').click();
  await closed;
  await expect(
    page.getByRole('link', { name: 'Create' }).first(),
  ).toBeVisible();
}

test('two ordinary users resolve to distinct catalog identities', async ({
  browser,
  baseURL,
}) => {
  const observations: string[] = [];
  for (const name of ['a', 'b'] as const) {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    await signIn(page, credential(name));
    const expected = `user:default/k05-user-${name}`;
    await page.goto('/settings');
    await expect(
      page.locator(`a[href="/catalog/default/user/k05-user-${name}"]`).first(),
    ).toBeVisible();
    observations.push(expected);
    await context.close();
  }
  expect(observations).toEqual([
    'user:default/k05-user-a',
    'user:default/k05-user-b',
  ]);
});

test('logout clears the portal session', async ({ page }) => {
  await signIn(page, credential('a'));
  await page.goto('/settings');
  await page.getByTestId('user-settings-menu').click();
  await page.getByTestId('sign-out').click();
  await expect(page.getByText('Keycloak', { exact: true })).toBeVisible();
  const response = await page.request.get(
    '/api/auth/oidc/refresh?env=production',
  );
  expect([400, 401]).toContain(response.status());
});

test('disabled user cannot refresh the portal session', async ({ page }) => {
  await signIn(page, credential('a'));
  try {
    await setUserEnabled('k05-user-a', false);
    await page.reload();
    await expect(page.getByText('Keycloak', { exact: true })).toBeVisible();
    const response = await page.request.get(
      '/api/auth/oidc/refresh?env=production',
    );
    expect([400, 401]).toContain(response.status());
  } finally {
    await setUserEnabled('k05-user-a', true);
  }
});

test('Keycloak user without email is denied', async ({ page }) => {
  const user = await disposableUser('a02-no-email', undefined);
  try {
    await page.goto('/');
    const popupPromise = page.waitForEvent('popup');
    await page.getByRole('button', { name: /sign in/i }).click();
    const popup = await popupPromise;
    await popup.locator('#username').fill(user.credentials.username);
    await popup.locator('#password').fill(user.credentials.password);
    const closed = popup.waitForEvent('close');
    await popup.locator('#kc-login').click();
    await Promise.race([closed, page.waitForTimeout(5_000)]);
    if (!popup.isClosed()) await popup.close();
    await page.goto('/create');
    await expect(page.getByText('Keycloak', { exact: true })).toBeVisible();
  } finally {
    await user.remove();
  }
});
