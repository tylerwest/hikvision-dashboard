import { expect, test } from '@playwright/test';

const LIVE =
  process.env.REQUIRE_LIVE === '1' && Boolean(process.env.NVR_USER && process.env.NVR_PASS);

test.describe('Live read-only system pages', () => {
  test.skip(!LIVE, 'Set REQUIRE_LIVE=1 with NVR credentials to run the live system checks');

  test.skip(({ browserName }) => browserName !== 'chromium', 'Live system checks run on Chromium');

  test('renders real device data and warnings without write controls', async ({ page }) => {
    await page.goto('/system');
    await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeVisible();
    const card = page.locator('.device-card');
    await expect(card).toBeVisible();
    await expect(card.locator('h2')).toHaveText(/\S+/);
    await expect(page.locator('.warning-item').first()).toBeVisible();
    await expect(page.getByText(/channels offline/)).toBeVisible();
    await expect(page.getByText('Serial', { exact: true })).toBeVisible();
    await expect(page.getByText('MAC address')).toBeVisible();
    await expect(page.getByText('Address', { exact: true })).toBeVisible();
    await expect(card.getByText(/^\d{1,3}(?:\.\d{1,3}){3}$/).first()).toBeVisible();
    await expect(card.getByText(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i).first()).toBeVisible();

    await page.goto('/system/time');
    await expect(page.getByRole('heading', { name: 'Time', level: 1 })).toBeVisible();
    // Device wall-clock with its own offset, not a UTC conversion.
    await expect(
      page.getByText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)$/),
    ).toBeVisible();
    await expect(page.getByText('NTP', { exact: true })).toBeVisible();

    await page.goto('/system/network');
    await expect(page.getByRole('heading', { name: 'Network', level: 1 })).toBeVisible();
    await expect(page.getByText(/^\d{1,3}(?:\.\d{1,3}){3}$/).first()).toBeVisible();
    await expect(page.getByText('255.255.255.0')).toBeVisible();
    await expect(page.getByText(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i).first()).toBeVisible();
    await expect(page.locator('.warning-callout')).toContainText('UPnP is enabled.');

    await page.goto('/system/storage');
    await expect(page.getByRole('heading', { name: 'Storage', level: 1 })).toBeVisible();
    await expect(page.getByText('Rolling: overwrite oldest footage')).toBeVisible();
    await expect(page.getByText('quota')).toBeVisible();

    await page.goto('/channels');
    await expect(page.getByRole('heading', { name: 'Channels', level: 1 })).toBeVisible();
    await expect(page.locator('.channel-card')).toHaveCount(4);
    await expect(page.locator('.channel-card-offline')).toHaveCount(2);
    await expect(page.getByText('Front Door')).toBeVisible();
    await expect(page.getByText('Back Door')).toBeVisible();

    await page.goto('/system/users');
    await expect(page.getByRole('heading', { name: 'Users', level: 1 })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'admin', exact: true })).toBeVisible();

    for (const route of ['/system', '/system/storage', '/system/users']) {
      await page.goto(route);
      await expect(page.locator('form')).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: /save|apply|edit|delete|reboot/i }),
      ).toHaveCount(0);
    }

    await page.goto('/system/time');
    await expect(page.getByRole('button', { name: 'Save time zone' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save NTP server' })).toBeVisible();

    await page.goto('/channels');
    await expect(page.getByRole('button', { name: 'Edit channel' })).toHaveCount(4);

    await page.goto('/system/audit');
    await expect(page.getByRole('heading', { name: 'Audit log', level: 1 })).toBeVisible();
  });
});
