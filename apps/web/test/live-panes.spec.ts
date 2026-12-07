import { expect, test } from '@playwright/test';

const LIVE =
  process.env.REQUIRE_LIVE === '1' && Boolean(process.env.NVR_USER && process.env.NVR_PASS);

test.describe('Live operator panes acceptance', () => {
  test.skip(!LIVE, 'Set REQUIRE_LIVE=1 with NVR credentials to run the live checks');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Live checks run on Chromium');
  test.setTimeout(180_000);

  test('Live focuses a channel and has no clock item', async ({ page }) => {
    await page.goto('/?channel=2');
    await expect(page.getByRole('heading', { name: 'Live', level: 1 })).toBeVisible();
    await expect(page.locator('.video-tile.tile-focused')).toHaveAttribute('data-channel-id', '2');
    await expect(page.locator('.health-strip')).not.toContainText('Clock');
    await expect(page.locator('.health-strip')).not.toContainText('Compared with the server');
    await expect(page.locator('.health-strip')).not.toContainText('placeholder');
  });

  test('Channels uses one button set and a full rolling disk is healthy', async ({ page }) => {
    await page.goto('/channels');
    await expect(page.getByRole('heading', { name: 'Channels', level: 1 })).toBeVisible();
    await expect(page.locator('.channel-card')).toHaveCount(4);
    await expect(page.getByText('Offline channels have no snapshot.')).toHaveCount(0);
    const offline = page.locator('.channel-card-offline').first();
    await expect(offline.getByRole('button', { name: 'Open snapshot' })).toBeDisabled();
    await expect(offline.getByRole('button', { name: 'Edit channel' })).toBeDisabled();
    await expect(offline.getByRole('button', { name: 'Open live view' })).toBeDisabled();

    await page.goto('/system/storage');
    await expect(page.getByText('Healthy', { exact: true })).toBeVisible();
    await expect(page.getByText('quota', { exact: true })).toBeVisible();
    await expect(page.getByText('Rolling: overwrite oldest footage')).toBeVisible();
    await expect(page.getByText(/free space flagged/i)).toHaveCount(0);
  });

  test('Events labels the source, offers windows, and opens the exact segment', async ({
    page,
  }) => {
    await page.goto('/events');
    await expect(page.getByRole('heading', { name: 'Events', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: '15 min', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('.event-row').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.event-source').first()).toHaveText('Continuous');

    await page.getByRole('button', { name: '5 min', exact: true }).click();
    await expect(page.getByRole('button', { name: '5 min', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    const link = page.locator('.event-open').first();
    await expect(link).toBeVisible({ timeout: 60_000 });
    const href = await link.getAttribute('href');
    expect(href).toContain('autoplay=1');
    expect(href).toContain('end=');
    await page.goto(href ?? '/playback');
    await expect(page.locator('.recording-item[aria-pressed="true"]').first()).toBeVisible({
      timeout: 60_000,
    });
  });

  test('warnings dismiss across reloads when the device reports any', async ({ page }) => {
    await page.goto('/system');
    const warnings = page.locator('.warning-item');
    const before = await warnings.count();
    test.skip(before === 0, 'the device reports no warnings to dismiss');
    await warnings
      .first()
      .getByRole('button', { name: /Dismiss warning/ })
      .click();
    await expect(warnings).toHaveCount(before - 1);

    await page.reload();
    await expect(warnings).toHaveCount(before - 1);
    await page.evaluate(() => window.localStorage.clear());
  });

  test('the Time zone round-trips and is audited', async ({ page }) => {
    await page.goto('/system/time');
    await expect(page.getByRole('heading', { name: 'Time', level: 1 })).toBeVisible();
    await expect(
      page.getByText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)$/),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Time zone' })).toBeVisible();

    const before = (await (await page.request.get('/api/system/time')).json()) as {
      timeZone: string;
    };
    const denver = 'MST+7:00:00MDT+6:00:00,M3.2.0/02:00:00,M11.1.0/02:00:00';
    const target = before.timeZone === denver ? 'America/Phoenix' : 'America/Denver';

    try {
      const zone = page.getByLabel('Time zone');
      await zone.selectOption(target);
      await page.getByRole('button', { name: 'Save time zone' }).click();
      await expect(page.getByText('Time zone saved and verified.')).toBeVisible({
        timeout: 60_000,
      });

      await page.goto('/system/audit');
      await expect(page.getByText('system.timezone.write').first()).toBeVisible();
      await expect(page.getByText(/Time\.timeZone/).first()).toBeVisible();
    } finally {
      // Always put the device back on the zone it started with.
      const session = (await (await page.request.get('/api/session')).json()) as {
        csrfToken: string;
      };
      await page.request.put('/api/system/time/zone', {
        data: { timeZone: before.timeZone },
        headers: { 'x-csrf-token': session.csrfToken },
      });
      await page.goto('/system/time');
      await expect(page.getByText(before.timeZone).first()).toBeVisible();
    }
  });

  test('System cards refresh on their own within 30 seconds', async ({ page }) => {
    await page.goto('/system');
    const freshness = page.locator('.freshness').first();
    await expect(freshness).toContainText(/Checked \d{2}:\d{2}:\d{2}/, { timeout: 30_000 });
    const before = await freshness.textContent();
    await expect
      .poll(() => freshness.textContent(), { timeout: 45_000, intervals: [2_000] })
      .not.toBe(before);
  });

  test('Network shows the MAC address and UPnP round-trips', async ({ page }) => {
    await page.goto('/system/network');
    await expect(page.getByRole('heading', { name: 'Network', level: 1 })).toBeVisible();
    await expect(page.getByText(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'HTTPS' })).toHaveCount(0);

    const disable = page.getByRole('button', { name: 'Disable UPnP' });
    const enable = page.getByRole('button', { name: 'Enable UPnP' });
    if (await disable.isVisible()) {
      await disable.click();
      await expect(page.getByText('Saved and verified.')).toBeVisible({ timeout: 60_000 });
      await expect(enable).toBeVisible();
      await page.reload();
      await expect(enable).toBeVisible();
      await enable.click();
      await expect(page.getByText('Saved and verified.')).toBeVisible({ timeout: 60_000 });
      await expect(disable).toBeVisible();
    } else {
      await enable.click();
      await expect(page.getByText('Saved and verified.')).toBeVisible({ timeout: 60_000 });
      await expect(disable).toBeVisible();
      await page.reload();
      await disable.click();
      await expect(page.getByText('Saved and verified.')).toBeVisible({ timeout: 60_000 });
      await expect(enable).toBeVisible();
    }
  });
});
