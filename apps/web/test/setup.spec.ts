import { expect, test } from '@playwright/test';

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const WEB_HOST = new URL(WEB_URL).hostname;
const MISSING_CONFIG_COPY =
  'The saved NVR configuration is missing or invalid. Fix or delete /data/config.json, then restart the container.';

/** Mock the signed-in session the dashboard gate runs behind. */
async function mockSignedIn(page: import('@playwright/test').Page) {
  await page.context().addCookies([
    {
      name: 'sid',
      value: 'mock-session-id',
      domain: WEB_HOST,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.route('**/api/session', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        user: { name: 'admin' },
        csrfToken: 'mock-csrf',
        expiresAt: '2026-12-01T18:00:00.000Z',
      }),
    }),
  );
}

/**
 * First-run setup is exercised with intercepted API responses so the suite can
 * run against a configured container: the browser flow is what this covers.
 */
test.describe('first-run setup', () => {
  test('collects the NVR connection and continues to sign-in', async ({ page }) => {
    let configured = false;
    let saved: Record<string, unknown> | null = null;
    let tested: Record<string, unknown> | null = null;

    await page.route('**/api/setup/test', async (route) => {
      tested = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });
    await page.route('**/api/setup', async (route) => {
      if (route.request().method() === 'POST') {
        saved = route.request().postDataJSON() as Record<string, unknown>;
        configured = true;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"restarting":true}',
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          configured ? { required: false } : { required: true, reason: 'missing' },
        ),
      });
    });

    await page.goto('/setup');
    await expect(page.getByRole('heading', { name: 'Connect the NVR' })).toBeVisible();
    await expect(
      page.getByText('These settings can be changed later under System / Configuration.'),
    ).toBeVisible();
    await expect(page.getByLabel('HTTP port')).toHaveValue('80');
    await expect(page.getByLabel('RTSP port')).toHaveValue('554');
    await expect(page.getByLabel('NTP server')).toHaveCount(0);

    await page.getByLabel('NVR address').fill('192.0.2.10');
    await page.getByLabel('Password', { exact: true }).fill('secret-password');
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByText('Connection succeeded. Save to finish setup.')).toBeVisible();

    await page.getByRole('button', { name: 'Save and continue' }).click();
    await expect(page).toHaveURL(/\/login/);

    expect(tested).toMatchObject({
      host: '192.0.2.10',
      user: 'admin',
      password: 'secret-password',
      httpPort: 80,
      rtspPort: 554,
    });
    expect(saved).toMatchObject({
      host: '192.0.2.10',
      user: 'admin',
      password: 'secret-password',
      httpPort: 80,
      rtspPort: 554,
    });
  });

  test('sends custom HTTP and RTSP ports in the test and save payloads', async ({ page }) => {
    let configured = false;
    let saved: Record<string, unknown> | null = null;
    let tested: Record<string, unknown> | null = null;

    await page.route('**/api/setup/test', async (route) => {
      tested = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });
    await page.route('**/api/setup', async (route) => {
      if (route.request().method() === 'POST') {
        saved = route.request().postDataJSON() as Record<string, unknown>;
        configured = true;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"restarting":true}',
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          configured ? { required: false } : { required: true, reason: 'missing' },
        ),
      });
    });

    await page.goto('/setup');
    await page.getByLabel('NVR address').fill('192.0.2.10');
    await page.getByLabel('Password', { exact: true }).fill('secret-password');
    await page.getByLabel('HTTP port').fill('8080');
    await page.getByLabel('RTSP port').fill('8554');
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByText('Connection succeeded. Save to finish setup.')).toBeVisible();
    expect(tested).toMatchObject({ httpPort: 8080, rtspPort: 8554 });

    await page.getByRole('button', { name: 'Save and continue' }).click();
    await expect(page).toHaveURL(/\/login/);
    expect(saved).toMatchObject({ httpPort: 8080, rtspPort: 8554 });
  });

  test('rejects out-of-range ports without submitting', async ({ page }) => {
    let submissions = 0;

    await page.route('**/api/setup/test', async (route) => {
      submissions += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });
    await page.route('**/api/setup', async (route) => {
      if (route.request().method() === 'POST') submissions += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"required":true,"reason":"missing"}',
      });
    });

    await page.goto('/setup');
    await page.getByLabel('NVR address').fill('192.0.2.10');
    await page.getByLabel('Password', { exact: true }).fill('secret-password');

    await page.getByLabel('HTTP port').fill('0');
    await expect(page.getByText('Enter a port between 1 and 65535.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Test connection' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Save and continue' })).toBeDisabled();

    await page.getByLabel('HTTP port').fill('80');
    await page.getByLabel('RTSP port').fill('70000');
    await expect(page.getByText('Enter a port between 1 and 65535.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Test connection' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Save and continue' })).toBeDisabled();

    expect(submissions).toBe(0);
  });

  test('keeps the setup page reachable without a session', async ({ page }) => {
    await page.route('**/api/setup', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"required":true,"reason":"invalid_config","message":"Enter the settings again."}',
      });
    });

    await page.goto('/setup');
    await expect(page.getByRole('heading', { name: 'Connect the NVR' })).toBeVisible();
    await expect(page.getByText('Enter the settings again.')).toBeVisible();
    await expect(page.getByLabel('NVR address')).toBeVisible();
  });

  test('blocks a ready app that loses its configuration instead of the wizard', async ({
    page,
  }) => {
    // A ready app mounts only the status route (no reason), so /setup* 404s
    // there: the gate must block in place, with no form and no redirect.
    await mockSignedIn(page);
    await page.route('**/api/setup', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"required":true}',
      });
    });

    await page.goto('/');
    await expect(page.getByText(MISSING_CONFIG_COPY)).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.shell')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save and continue' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
  });

  test('shows no writable setup form in a ready app reached directly', async ({ page }) => {
    await page.route('**/api/setup', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"required":true}',
      });
    });

    await page.goto('/setup');
    await expect(page.getByText(MISSING_CONFIG_COPY)).toBeVisible();
    await expect(page).toHaveURL(/\/setup$/);
    await expect(page.getByRole('heading', { name: 'Connect the NVR' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save and continue' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
    await expect(page.getByLabel('NVR address')).toHaveCount(0);
  });

  test('redirects to the wizard in genuine setup mode', async ({ page }) => {
    await mockSignedIn(page);
    await page.route('**/api/setup', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"required":true,"reason":"missing"}',
      });
    });

    await page.goto('/');
    await expect(page).toHaveURL(/\/setup$/);
    await expect(page.getByRole('heading', { name: 'Connect the NVR' })).toBeVisible();
    await expect(page.getByLabel('NVR address')).toBeVisible();
  });
});
