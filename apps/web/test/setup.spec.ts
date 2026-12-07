import { expect, test } from '@playwright/test';

/**
 * First-run setup is exercised with intercepted API responses so the suite can
 * run against a configured container: the browser flow is what this covers.
 */
test.describe('first-run setup', () => {
  test('collects the NVR connection and continues to sign-in', async ({ page }) => {
    let configured = false;
    let saved: Record<string, unknown> | null = null;

    await page.route('**/api/setup/test', async (route) => {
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
    await expect(page.getByLabel('HTTP port')).toHaveCount(0);
    await expect(page.getByLabel('RTSP port')).toHaveCount(0);
    await expect(page.getByLabel('NTP server')).toHaveCount(0);

    await page.getByLabel('NVR address').fill('192.0.2.10');
    await page.getByLabel('Password', { exact: true }).fill('secret-password');
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByText('Connection succeeded. Save to finish setup.')).toBeVisible();

    await page.getByRole('button', { name: 'Save and continue' }).click();
    await expect(page).toHaveURL(/\/login/);

    expect(saved).toMatchObject({
      host: '192.0.2.10',
      user: 'admin',
      password: 'secret-password',
      httpPort: 80,
      rtspPort: 554,
    });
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
});
