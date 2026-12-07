import { expect, test } from '@playwright/test';
import { fullLoginMatrix } from './auth-state';
import { signIn } from './sign-in';

const username = process.env.NVR_USER;
const password = process.env.NVR_PASS;
const webUrl = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const webHost = new URL(webUrl).hostname;
const credentialsMissing = !username || !password;

// This suite exercises the signed-out login flow, so it must not inherit the
// shared session that the other projects reuse.
test.use({ storageState: { cookies: [], origins: [] } });

test.beforeEach(() => {
  test.slow();
});

test('shows the device lock wait time instead of invalid credentials (mocked API)', async ({
  page,
}) => {
  await page.route('**/api/session', (route) => {
    if (route.request().method() === 'POST') {
      return route.fulfill({
        status: 423,
        headers: { 'retry-after': '600' },
        contentType: 'application/json',
        body: JSON.stringify({ error: 'device_locked', retryAfterSeconds: 600 }),
      });
    }
    return route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'unauthorized' }),
    });
  });

  await page.goto('/login');
  await page.getByLabel('Username').fill('admin');
  await page.getByLabel('Password').fill('wrong');
  await page.getByRole('button', { name: 'Sign in' }).click();

  const error = page.locator('.form-error');
  await expect(error).toContainText('Device account locked. Wait 10 minutes');
  await expect(error).toContainText('do not retry');
  await expect(error).not.toContainText('Invalid username or password');
});

test('login, shell, logout, and no credential leak', async ({ page, context }, testInfo) => {
  test.skip(credentialsMissing, 'NVR_USER and NVR_PASS are required for the live login test');

  // On the Windows dev host every UI login is a real NVR authentication, and the
  // device locks accounts after repeated attempts. Chrome and Edge share
  // Chromium's engine, so by default the login matrix stays on Chromium and
  // Firefox. Set LOGIN_MATRIX=full to include the branded builds.
  const defaultMatrix = testInfo.project.name === 'chromium' || testInfo.project.name === 'firefox';
  test.skip(
    !fullLoginMatrix && !defaultMatrix,
    'login matrix runs on Chromium and Firefox to keep device authentications low (LOGIN_MATRIX=full overrides)',
  );

  const requestUrls: string[] = [];
  page.on('request', (request) => requestUrls.push(request.url()));

  // Logged out: the shell redirects to login and remembers the target.
  await page.goto('/');
  await expect(page).toHaveURL(/\/login\?next=%2F/);

  await signIn(page);

  // Header is populated from the health contract.
  await expect(page.locator('.device-model')).toHaveText(/\S+/);
  await expect(page.locator('.user-name')).toHaveText(username as string);
  await expect(page.getByRole('link', { name: 'Live' })).toBeVisible();

  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  for (const label of ['Live', 'Playback', 'Channels', 'System']) {
    await expect(nav.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(nav.getByRole('link', { name: 'Playback' })).toHaveAttribute('href', '/playback');
  await expect(nav.getByRole('link', { name: 'Channels' })).toHaveAttribute('href', '/channels');
  await expect(nav.getByRole('link', { name: 'System' })).toHaveAttribute('href', '/system');

  // The reference NVR clock is in 1970, so the warning must be visible. The
  // contract is conditional: if the clock is fixed, the banner must be absent.
  const health = await page.evaluate(async () => {
    const response = await fetch('/api/health');
    return response.json() as Promise<{
      clock: { ok: boolean } | null;
    }>;
  });
  const clockBanner = page.getByRole('alert').filter({ hasText: 'Device clock is wrong' });

  if (health.clock && !health.clock.ok) {
    await expect(clockBanner).toBeVisible();
    await expect(clockBanner).toContainText('Playback dates may be inaccurate');
    await clockBanner.getByRole('button', { name: 'Dismiss' }).click();
    await expect(clockBanner).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Live', exact: true })).toBeVisible();
    await expect(clockBanner).toHaveCount(0);
  } else {
    await expect(clockBanner).toHaveCount(0);
  }

  // The CSRF cookie is issued by GET /api/session after the shell loads.
  await expect
    .poll(async () => (await context.cookies()).find((cookie) => cookie.name === '_csrf')?.value)
    .toBeTruthy();

  const cookies = await context.cookies();
  const sessionCookie = cookies.find((cookie) => cookie.name === 'sid');
  expect(sessionCookie).toBeTruthy();
  expect(sessionCookie?.httpOnly).toBe(true);
  expect(sessionCookie?.secure).toBe(false);
  expect(cookies.every((cookie) => !cookie.value.includes(password as string))).toBe(true);

  // The API test asserts the exact Set-Cookie flags; Playwright's cookie jar
  // normalises some attributes, so check the ones the browser exposes.
  expect(sessionCookie?.sameSite).toBe('Lax');

  const stored = await page.evaluate(() =>
    JSON.stringify({
      local: { ...window.localStorage },
      session: { ...window.sessionStorage },
    }),
  );
  expect(stored).not.toContain(password as string);

  // The password is only ever in the POST body; it must not reach a URL.
  expect(requestUrls.length).toBeGreaterThan(0);
  for (const requestUrl of requestUrls) {
    expect(requestUrl).not.toContain(password as string);
    expect(requestUrl).not.toContain(encodeURIComponent(password as string));
  }

  // Logout destroys the server session and clears both cookies.
  await page.getByLabel('Account menu').click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await page.waitForURL((url) => url.pathname === '/login');
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();

  const cookiesAfter = await context.cookies();
  expect(cookiesAfter.find((cookie) => cookie.name === 'sid')).toBeUndefined();
  expect(cookiesAfter.find((cookie) => cookie.name === '_csrf')).toBeUndefined();

  const sessionAfter = await page.request.get('/api/session');
  expect(sessionAfter.status()).toBe(401);
});

test('an expired session redirects to login and returns to the original path', async ({
  page,
  context,
}, testInfo) => {
  test.skip(credentialsMissing, 'NVR_USER and NVR_PASS are required for the live login test');
  // One browser is enough for the stale-cookie path, and every run of it costs
  // a real device authentication.
  test.skip(
    testInfo.project.name !== 'chromium',
    'Run the stale-cookie path once on the chromium project, not per browser',
  );

  await context.addCookies([
    {
      name: 'sid',
      value: 'stale-session-cookie',
      domain: webHost,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);

  // The proxy lets the request through because a cookie exists; the API
  // rejects it, and the client-side 401 handler performs the redirect.
  await page.goto('/');
  await expect(page).toHaveURL(/\/login\?next=%2F/);

  await signIn(page);
  await expect(page.locator('.device-model')).toHaveText(/\S+/);
});
