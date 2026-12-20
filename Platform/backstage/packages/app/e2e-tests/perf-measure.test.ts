/*
 * Đo thời gian và chụp giao diện trên hệ thống thật để lấy số liệu cho báo cáo.
 *
 * Chạy:
 *   CI=true PLAYWRIGHT_URL=https://<host> PERF_STAGE=<stage> \
 *     yarn playwright test packages/app/e2e-tests/perf-measure.test.ts \
 *     --project=app --reporter=list --retries=0 --workers=1
 *
 * PERF_STAGE:
 *   create  – đo tải trang, tạo hai ứng dụng đo và bấm giờ tác vụ khởi tạo
 *   wait    – chờ CI, triển khai Monolithic, tự khởi tạo Microservice
 *   runtime – nghiệm thu cấu hình thời gian chạy qua Vault, trợ lý AI, ảnh chụp
 *
 * Kết quả ghi vào PERF_OUT (mặc định ../perf-results); ứng dụng đo được gỡ bằng
 * scripts/remove-app.sh sau khi đo xong.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';

const stage = process.env.PERF_STAGE ?? 'create';
const outDir = resolve(process.env.PERF_OUT ?? resolve(process.cwd(), '../perf-results'));
const shotDir = resolve(outDir, 'screens');
const statePath = resolve(outDir, 'state.json');
mkdirSync(shotDir, { recursive: true });

type State = Record<string, any>;
const loadState = (): State =>
  existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
const saveState = (patch: State) => {
  const next = { ...loadState(), ...patch };
  writeFileSync(statePath, JSON.stringify(next, null, 2));
  return next;
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function privateEnv(): Record<string, string> {
  return Object.fromEntries(
    readFileSync(resolve(process.cwd(), '../.env'), 'utf8')
      .split(/\r?\n/)
      .filter(l => l && !l.trimStart().startsWith('#') && l.includes('='))
      .map(l => {
        const i = l.indexOf('=');
        return [l.slice(0, i), l.slice(i + 1).replace(/^['"]|['"]$/g, '')];
      }),
  );
}

async function gh(path: string) {
  const env = privateEnv();
  const r = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    },
  });
  if (r.status !== 200) return undefined;
  return r.json() as Promise<any>;
}

function sh(cmd: string, args: string[]) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function signIn(browser: Browser, baseURL: string, shots = false) {
  const context = await browser.newContext({
    baseURL,
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const password = readFileSync(
    resolve(process.cwd(), '../.secrets/k05-user-a-password'),
    'utf8',
  ).trim();
  await page.goto('/');
  const signInButton = page.getByRole('button', { name: /sign in/i });
  await expect(signInButton).toBeVisible();
  if (shots) await page.screenshot({ path: resolve(shotDir, '4.10a-portal-login.png') });
  const started = Date.now();
  const popupPromise = page.waitForEvent('popup');
  await signInButton.click();
  const popup = await popupPromise;
  await popup.locator('#username').waitFor();
  if (shots) await popup.screenshot({ path: resolve(shotDir, '4.10b-keycloak-login.png') });
  await popup.locator('#username').fill('k05-user-a');
  await popup.locator('#password').fill(password);
  const closed = popup.waitForEvent('close');
  await popup.locator('#kc-login').click();
  await closed;
  await expect(page.getByRole('link', { name: 'Create' }).first()).toBeVisible();
  const loginMs = Date.now() - started;

  const tokenPromise = page.waitForRequest(req =>
    new URL(req.url()).pathname.startsWith('/api/') &&
    !!req.headers().authorization?.startsWith('Bearer '),
  );
  await page.goto('/');
  const token = (await tokenPromise).headers().authorization!;
  return { context, page, token, loginMs };
}

async function timedGoto(page: Page, path: string, ready: () => Promise<void>) {
  const started = Date.now();
  await page.goto(path);
  await ready();
  return Date.now() - started;
}

async function waitTask(context: BrowserContext, token: string, id: string) {
  for (let i = 0; i < 600; i += 1) {
    const r = await context.request.get(`/api/scaffolder/v2/tasks/${id}`, {
      headers: { Authorization: token },
    });
    const task = await r.json();
    if (['failed', 'completed', 'cancelled'].includes(task.status)) return task;
    await sleep(500);
  }
  throw new Error(`task ${id} timeout`);
}

async function createApp(
  context: BrowserContext,
  token: string,
  templateRef: string,
  values: Record<string, unknown>,
) {
  const started = Date.now();
  const r = await context.request.post('/api/scaffolder/v2/tasks', {
    headers: { Authorization: token },
    data: { templateRef, values },
  });
  expect(r.status()).toBe(201);
  const { id } = await r.json();
  const task = await waitTask(context, token, id);
  const clientMs = Date.now() - started;
  const serverMs =
    Date.parse(task.lastHeartbeatAt ?? task.last_heartbeat_at) -
    Date.parse(task.createdAt ?? task.created_at);
  return { id, status: task.status, clientMs, serverMs, completedAt: Date.now() };
}

test.describe.configure({ mode: 'serial' });
test.use({ screenshot: 'off', trace: 'off', video: 'off' });

test('perf: create stage', async ({ browser, baseURL }) => {
  test.skip(stage !== 'create');
  test.setTimeout(15 * 60_000);
  if (!baseURL) throw new Error('PLAYWRIGHT_URL is required');
  const suffix = Date.now().toString(36).slice(-5);
  const mono = `perf-mono-${suffix}`;
  const micro = `perf-micro-${suffix}`;

  const s = await signIn(browser, baseURL, true);
  const { page, context, token } = s;

  // Tải trang: 5 lượt mỗi trang, đo đến khi nội dung chính hiển thị.
  const home: number[] = [];
  const catalog: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    home.push(
      await timedGoto(page, '/home', async () => {
        await expect(page.getByRole('article').first()).toBeVisible();
        await page.waitForLoadState('networkidle');
      }),
    );
    catalog.push(
      await timedGoto(page, '/', async () => {
        await expect(page.getByRole('table').first()).toBeVisible();
        await page.waitForLoadState('networkidle');
      }),
    );
  }
  await page.goto('/home');
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: resolve(shotDir, '4.11-home.png') });

  saveState({ mono, micro, loginMs: s.loginMs, homeMs: home, catalogMs: catalog });

  // Biểu mẫu khởi tạo (chỉ chụp, không gửi).
  await page.goto('/create/templates/default/monolithic-docker');
  await page.getByText(/Application name/i).first().waitFor();
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: resolve(shotDir, '4.14-template-form.png') });

  const common = {
    owner: 'group:default/backstage-users',
    system: 'system:default/examples',
  };
  const monoTask = await createApp(context, token, 'template:default/monolithic-docker', {
    appName: mono,
    description: 'Performance measurement fixture (monolithic)',
    runtime: 'nodejs',
    ...common,
  });
  saveState({ monoTask });
  expect(monoTask.status).toBe('completed');

  const microTask = await createApp(context, token, 'template:default/microservice-gitops', {
    appName: micro,
    description: 'Performance measurement fixture (microservice)',
    services: [
      { name: 'api', description: 'Measurement API', runtime: 'nodejs', exposure: 'auto' },
    ],
    environment: 'development',
    ...common,
  });
  saveState({ microTask });
  expect(microTask.status).toBe('completed');

  await page.goto(`/create/tasks/${monoTask.id}`);
  await page.waitForLoadState('networkidle');
  await sleep(1500);
  await page.screenshot({ path: resolve(shotDir, '4.15-task-result.png'), fullPage: true });
  await context.close();
});

async function ciRun(repo: string) {
  const env = privateEnv();
  const runs = await gh(`/repos/${env.GITHUB_CENTRAL_OWNER}/${repo}/actions/runs?per_page=5`);
  const all = runs?.workflow_runs ?? [];
  if (!all.length) return undefined;
  if (all.some((r: any) => r.status !== 'completed')) return { status: 'in_progress' };
  // Lượt dựng và triển khai thật là lượt mới nhất (lượt push đầu chỉ kiểm thử).
  const run = all[0];
  const jobs = await gh(`/repos/${env.GITHUB_CENTRAL_OWNER}/${repo}/actions/runs/${run.id}/jobs`);
  return {
    status: run.status,
    conclusion: run.conclusion,
    createdAt: run.created_at,
    startedAt: run.run_started_at,
    updatedAt: run.updated_at,
    runMs: Date.parse(run.updated_at) - Date.parse(run.run_started_at),
    queuedToDoneMs: Date.parse(run.updated_at) - Date.parse(run.created_at),
    jobs: (jobs?.jobs ?? []).map((j: any) => ({
      name: j.name,
      conclusion: j.conclusion,
      ms: Date.parse(j.completed_at) - Date.parse(j.started_at),
    })),
  };
}

test('perf: wait stage', async () => {
  test.skip(stage !== 'wait');
  test.setTimeout(30 * 60_000);
  const st = loadState();
  const out: State = {};
  const deadline = Date.now() + 25 * 60_000;

  // Monolithic: CI xong + container chạy đúng commit.
  while (Date.now() < deadline) {
    const run = await ciRun(st.mono);
    if (run?.status === 'completed') {
      out.monoCi = run;
      break;
    }
    await sleep(5000);
  }
  for (; Date.now() < deadline; await sleep(3000)) {
    try {
      const health = sh('docker', ['inspect', '-f', '{{.State.Health.Status}} {{.Created}}', `mono-${st.mono}`]);
      if (health.startsWith('healthy')) {
        out.monoHealthyAt = Date.now();
        out.monoContainerCreated = health.split(' ')[1];
        break;
      }
    } catch {
      /* container chưa tồn tại */
    }
  }
  out.monoTaskToHealthyMs = out.monoHealthyAt - st.monoTask.completedAt;
  saveState(out);

  // Microservice: CI xong, tự khởi tạo (namespace), Argo Synced/Healthy.
  while (Date.now() < deadline) {
    const run = await ciRun(st.micro);
    if (run?.status === 'completed') {
      out.microCi = run;
      break;
    }
    await sleep(5000);
  }
  for (; Date.now() < deadline; await sleep(3000)) {
    try {
      const ns = sh('kubectl', [
        'get', 'ns', '-l', `app.kubernetes.io/part-of=${st.micro}`,
        '-o', 'jsonpath={.items[0].metadata.creationTimestamp}',
      ]) || sh('bash', ['-c', `kubectl get ns -o name | grep -q '${st.micro}$' && kubectl get ns $(kubectl get ns -o name | grep '${st.micro}$' | cut -d/ -f2) -o jsonpath='{.metadata.creationTimestamp}'`]);
      if (ns) {
        out.microNamespaceCreated = ns;
        break;
      }
    } catch {
      /* chưa khởi tạo */
    }
  }
  for (; Date.now() < deadline; await sleep(3000)) {
    try {
      const s = sh('kubectl', [
        '-n', 'argocd', 'get', 'application', st.micro,
        '-o', 'jsonpath={.status.sync.status} {.status.health.status}',
      ]);
      if (s === 'Synced Healthy') {
        out.microHealthyAt = Date.now();
        break;
      }
    } catch {
      /* chưa có */
    }
  }
  out.microCiDoneToNamespaceMs =
    Date.parse(out.microNamespaceCreated) - Date.parse(out.microCi.updatedAt);
  out.microCiDoneToHealthyMs = out.microHealthyAt - Date.parse(out.microCi.updatedAt);
  out.microTaskToHealthyMs = out.microHealthyAt - st.microTask.completedAt;
  saveState(out);
  expect(out.monoHealthyAt).toBeTruthy();
  expect(out.microHealthyAt).toBeTruthy();
});

async function runtimeAcceptance(
  context: BrowserContext,
  token: string,
  app: string,
  service: string,
  observe: () => string,
) {
  const headers = { Authorization: token };
  const list = await (await context.request.get(`/api/ai-ops/projects/${app}/runtime`, { headers })).json();
  const svc = list.services.find((x: any) => x.service === service) ?? list.services[0];
  const value = `perf-${Date.now().toString(36)}`;
  const t0 = Date.now();
  const put = await context.request.put(
    `/api/ai-ops/projects/${app}/runtime/${svc.service}/vars/PERF_CHECK`,
    { headers, data: { value, version: svc.version ?? 0 } },
  );
  const putStatus = put.status();
  const apply = await context.request.post(`/api/ai-ops/projects/${app}/runtime/apply`, {
    headers,
    data: {},
  });
  const applyStatus = apply.status();
  const applyBody = await apply.text();
  let seenMs: number | undefined;
  for (let i = 0; i < 200; i += 1) {
    try {
      if (observe().includes(`PERF_CHECK=${value}`)) {
        seenMs = Date.now() - t0;
        break;
      }
    } catch {
      /* đang khởi động lại */
    }
    await sleep(3000);
  }
  return { service: svc.service, putStatus, applyStatus, applyBody: applyBody.slice(0, 300), seenMs };
}

test('perf: runtime stage', async ({ browser, baseURL }) => {
  test.skip(stage !== 'runtime');
  test.setTimeout(30 * 60_000);
  if (!baseURL) throw new Error('PLAYWRIGHT_URL is required');
  const st = loadState();
  const { context, page, token } = await signIn(browser, baseURL);
  const headers = { Authorization: token };

  // Ảnh chụp danh mục và trang thành phần.
  await page.goto('/');
  await expect(page.getByRole('table').first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: resolve(shotDir, '4.12-catalog.png') });
  await page.goto(`/catalog/default/component/${st.micro}`);
  await page.waitForLoadState('networkidle');
  await sleep(2000);
  await page.screenshot({ path: resolve(shotDir, '4.13-component.png'), fullPage: true });

  // Nghiệm thu cấu hình thời gian chạy qua Vault.
  const mono = await runtimeAcceptance(context, token, st.mono, st.mono, () =>
    sh('docker', ['inspect', '-f', '{{range .Config.Env}}{{println .}}{{end}}', `mono-${st.mono}`]),
  );
  saveState({ runtimeMono: mono });
  const micro = await runtimeAcceptance(context, token, st.micro, 'api', () =>
    sh('bash', ['-c', `kubectl -n $(kubectl get ns -o name | grep '${st.micro}$' | cut -d/ -f2) exec deploy/${st.micro}-api -- env`]),
  );
  saveState({ runtimeMicro: micro });

  // Trợ lý AI: lấy mẫu tài nguyên trước và trong lúc phân tích.
  const end = new Date();
  const start = new Date(end.getTime() - 30 * 60_000);
  const aiStart = Date.now();
  const analyze = await context.request.post(`/api/ai-ops/projects/${st.micro}/analyze`, {
    headers,
    data: { service: 'api', environment: 'development', start: start.toISOString(), end: end.toISOString() },
    timeout: 180_000,
  });
  const aiBody = await analyze.json().catch(() => ({}));
  saveState({
    ai: {
      status: analyze.status(),
      clientMs: Date.now() - aiStart,
      durationMs: aiBody.durationMs,
      startedAt: aiStart,
      endedAt: Date.now(),
      verdict: aiBody.status ?? aiBody.summary?.slice?.(0, 120),
    },
  });

  // Ảnh chụp các thẻ của thành phần.
  for (const [sub, file, app] of [
    ['github-actions', '4.16-cicd.png', st.mono],
    ['kubernetes', '4.17-kubernetes.png', st.micro],
    ['runtime-config', '4.18-runtime.png', st.micro],
  ] as const) {
    await page.goto(`/catalog/default/component/${app}/${sub}`);
    await page.waitForLoadState('networkidle');
    await sleep(4000);
    await page.screenshot({ path: resolve(shotDir, file), fullPage: true });
  }
  await page.goto('/operations');
  await page.waitForLoadState('networkidle');
  await sleep(3000);
  await page.screenshot({ path: resolve(shotDir, '4.19-operations.png'), fullPage: true });
  await context.close();
});

async function argoSignIn(browser: Browser, user: 'a' | 'b') {
  const env = privateEnv();
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const password = readFileSync(
    resolve(process.cwd(), `../.secrets/k05-user-${user}-password`),
    'utf8',
  ).trim();
  await page.goto(`${env.ARGOCD_PUBLIC_URL}/login`);
  await page.getByRole('button', { name: /keycloak/i }).click();
  await page.locator('#username').fill(`k05-user-${user}`);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
  await page.waitForURL(/applications/);
  await page.waitForLoadState('networkidle');
  await sleep(3000);
  return { context, page, base: env.ARGOCD_PUBLIC_URL };
}

test('perf: tools screenshots', async ({ browser }) => {
  test.skip(stage !== 'tools');
  test.setTimeout(10 * 60_000);
  const st = loadState();
  const env = privateEnv();

  const a = await argoSignIn(browser, 'a');
  await a.page.screenshot({ path: resolve(shotDir, '4.21-argocd-creator.png') });
  await a.page.screenshot({ path: resolve(shotDir, '5.3a-argocd-creator.png') });
  await a.page.goto(`${a.base}/applications/argocd/${st.micro}`);
  await a.page.waitForLoadState('networkidle');
  await sleep(4000);
  await a.page.screenshot({ path: resolve(shotDir, '5.2-argocd-synced.png') });
  // Thử đồng bộ bằng tài khoản người dùng thường: phải bị từ chối.
  await a.page.locator('button', { hasText: /^\s*SYNC\s*$/i }).first().click({ timeout: 10_000 }).catch(() => {});
  await sleep(2000);
  await a.page.locator('button', { hasText: /SYNCHRONIZE/i }).first().click({ timeout: 10_000 }).catch(() => {});
  await sleep(3000);
  await a.page.screenshot({ path: resolve(shotDir, '5.5-argocd-sync-denied.png') });
  await a.context.close();

  const b = await argoSignIn(browser, 'b');
  await b.page.screenshot({ path: resolve(shotDir, '5.3b-argocd-other.png') });
  await b.context.close();

  // Grafana: đăng nhập quản trị, bảng điều khiển Microservices / K3s.
  const g = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
  const gp = await g.newPage();
  await gp.goto(`${env.GRAFANA_URL}/login`);
  await gp.locator('input[name="user"]').fill(env.GRAFANA_ADMIN_USER);
  await gp.locator('input[name="password"]').fill(env.GRAFANA_ADMIN_PASSWORD);
  await gp.getByRole('button', { name: /log in/i }).click({ timeout: 15_000 });
  await gp.waitForURL(u => !u.pathname.startsWith('/login'));
  const ns = sh('bash', ['-c', `kubectl get ns -o name | grep '${st.micro}$' | cut -d/ -f2`]);
  await gp.goto(`${env.GRAFANA_URL}/d/microservices-k3s?var-namespace=${ns}&from=now-1h&to=now&kiosk`);
  await gp.waitForLoadState('networkidle');
  await sleep(6000);
  await gp.screenshot({ path: resolve(shotDir, '4.20-grafana.png') });
  await g.close();

  // Prometheus (cổng vòng lặp): CPU và bộ nhớ máy chủ quanh lượt phân tích AI.
  const p = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pp = await p.newPage();
  const endIso = new Date(st.ai.endedAt + 10 * 60_000).toISOString();
  const expr = encodeURIComponent('100*(1-avg(rate(node_cpu_seconds_total{mode="idle"}[1m])))');
  const mem = encodeURIComponent('(node_memory_MemTotal_bytes-node_memory_MemAvailable_bytes)/1048576');
  await pp.goto(
    `http://127.0.0.1:9090/graph?g0.expr=${expr}&g0.tab=0&g0.range_input=30m&g0.end_input=${endIso}` +
      `&g1.expr=${mem}&g1.tab=0&g1.range_input=30m&g1.end_input=${endIso}`,
  );
  await pp.waitForLoadState('networkidle');
  await sleep(5000);
  await pp.screenshot({ path: resolve(shotDir, '5.4-prometheus.png'), fullPage: true });
  await p.close();
});

// Che định danh nội bộ (tài khoản, địa chỉ máy chủ, kho cấu hình) trước khi chụp.
const SENSITIVE = /Ch3nT0|ledoanmanh|161\.97\.177\.77|platform-gitops|noreply\.github/i;
async function safeShot(page: Page, file: string, fullPage = false) {
  await page.screenshot({
    path: resolve(shotDir, file),
    fullPage,
    mask: [page.getByText(SENSITIVE)],
    maskColor: '#8a8a8a',
  });
}

test('perf: reshoot redacted', async ({ browser, baseURL }) => {
  test.skip(stage !== 'reshoot');
  test.setTimeout(10 * 60_000);
  if (!baseURL) throw new Error('PLAYWRIGHT_URL is required');
  const st = loadState();
  const { context, page } = await signIn(browser, baseURL);

  await page.goto(`/create/tasks/${st.monoTask.id}`);
  await page.waitForLoadState('networkidle');
  await sleep(2000);
  await safeShot(page, '4.15-task-result.png', true);

  await page.goto(`/catalog/default/component/${st.mono}/github-actions`);
  await page.waitForLoadState('networkidle');
  await sleep(4000);
  await safeShot(page, '4.16-cicd.png', true);

  // Trang Vận hành: bấm Analyze trên giao diện và chờ báo cáo.
  await page.goto('/operations');
  await page.waitForLoadState('networkidle');
  await sleep(2000);
  const aiStart = Date.now();
  await page.getByRole('button', { name: /analyze/i }).click({ timeout: 15_000 });
  await page.getByText(/evidence|finding|insufficient|summary|healthy/i).nth(1).waitFor({ timeout: 180_000 }).catch(() => {});
  await page.waitForLoadState('networkidle');
  await sleep(3000);
  saveState({ aiUiMs: Date.now() - aiStart });
  await safeShot(page, '4.19-operations.png', true);
  await context.close();

  const a = await argoSignIn(browser, 'a');
  await safeShot(a.page, '4.21-argocd-creator.png');
  await safeShot(a.page, '5.3a-argocd-creator.png');
  await a.page.goto(`${a.base}/applications/argocd/${st.micro}`);
  await a.page.waitForLoadState('networkidle');
  await sleep(4000);
  await safeShot(a.page, '5.2-argocd-synced.png');
  await a.page.locator('button', { hasText: /^\s*SYNC\s*$/i }).first().click({ timeout: 10_000 }).catch(() => {});
  await sleep(2000);
  await a.page.locator('button', { hasText: /SYNCHRONIZE/i }).first().click({ timeout: 10_000 }).catch(() => {});
  await sleep(3000);
  await safeShot(a.page, '5.5-argocd-sync-denied.png');
  await a.context.close();
});
