/*
 * Copyright 2020 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, request, test } from '@playwright/test';
import type { Page } from '@playwright/test';

test.use({ screenshot: 'off', trace: 'off', video: 'off' });

function readPrivatePlatformEnv(): Record<string, string> {
  try {
    return Object.fromEntries(
      readFileSync(resolve(process.cwd(), '../.env'), 'utf8')
        .split(/\r?\n/)
        .filter(line => line && !line.trimStart().startsWith('#'))
        .map(line => {
          const separator = line.indexOf('=');
          return [
            line.slice(0, separator),
            line.slice(separator + 1).replace(/^['"]|['"]$/g, ''),
          ];
        })
        .filter(([key]) => key),
    );
  } catch {
    return {};
  }
}

function keycloakCredentials() {
  const privateEnv = readPrivatePlatformEnv();
  const username =
    process.env.KEYCLOAK_BACKSTAGE_USER ?? privateEnv.KEYCLOAK_BACKSTAGE_USER;
  const password =
    process.env.KEYCLOAK_BACKSTAGE_PASSWORD ??
    privateEnv.KEYCLOAK_BACKSTAGE_PASSWORD;

  if (!username || !password) {
    throw new Error(
      'Set KEYCLOAK_BACKSTAGE_USER and KEYCLOAK_BACKSTAGE_PASSWORD, or provide them in Platform/.env',
    );
  }

  return { username, password };
}

function unknownIdentityCredentials() {
  try {
    const fixture = JSON.parse(
      readFileSync(
        resolve(process.cwd(), '../.secrets/keycloak-unknown-user.json'),
        'utf8',
      ),
    );
    if (fixture.username && fixture.password) {
      return { username: fixture.username, password: fixture.password };
    }
  } catch {
    // Report one stable error below without exposing private fixture contents.
  }

  throw new Error(
    'Provide Platform/.secrets/keycloak-unknown-user.json with username and password',
  );
}

async function signInWithKeycloak(
  page: Page,
  credentials: { username: string; password: string },
) {
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: /sign in/i }).click();
  const popup = await popupPromise;
  await popup.locator('#username').fill(credentials.username);
  await popup.locator('#password').fill(credentials.password);
  const popupClosed = popup.waitForEvent('close');
  await popup.locator('#kc-login').click();
  await popupClosed;
}

test('Keycloak protects the portal and supports the developer journey', async ({
  page,
  baseURL,
}) => {
  const anonymous = await request.newContext({ baseURL });
  const tasksResponse = await anonymous.get('/api/scaffolder/v2/tasks');
  expect([401, 403]).toContain(tasksResponse.status());
  await anonymous.dispose();

  await page.goto('/create/tasks');
  await expect(page.getByText('Keycloak', { exact: true })).toBeVisible();
  await expect(page.getByText(/guest/i)).toHaveCount(0);

  await signInWithKeycloak(page, keycloakCredentials());

  await page.goto('/');
  await expect(
    page.getByRole('link', { name: 'example-website', exact: true }),
  ).toBeVisible();
  await page
    .getByRole('link', { name: 'example-website', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'example-website', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Overview', { exact: true })).toBeVisible();

  await page.goto('/create');
  await expect(
    page.getByText('Example Node.js Template', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Choose', exact: true }).click();
  await expect(page.getByRole('textbox', { name: /^Name/ })).toBeVisible();
  await page.getByRole('textbox', { name: /^Name/ }).fill('oidc-e2e-check');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(
    page.getByText('Repository Location', { exact: true }),
  ).toBeVisible();

  await page.goto('/settings');
  await page.getByTestId('user-settings-menu').click();
  await page.getByTestId('sign-out').click();
  await expect(page.getByText('Keycloak', { exact: true })).toBeVisible();
  await expect(page.getByText(/guest/i)).toHaveCount(0);
});

test('Keycloak user without a catalog identity is denied', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Keycloak', { exact: true })).toBeVisible();

  await signInWithKeycloak(page, unknownIdentityCredentials());

  await expect(page.getByText('Keycloak', { exact: true })).toBeVisible();
  await expect(
    page.getByText(/unable to resolve user identity|failed to sign.?in/i),
  ).toBeVisible();
  await page.goto('/create');
  await expect(page.getByText('Keycloak', { exact: true })).toBeVisible();
});
