import path from 'node:path';
import { expect, test } from '@playwright/test';

const OUT = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-15');

test.use({ viewport: { width: 1440, height: 1000 } });

test('capture the operator panes from the live container', async ({ page }) => {
  test.setTimeout(240_000);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Live', level: 1 })).toBeVisible();
  await expect(page.locator('.video-tile[data-state="playing"]').first()).toBeVisible({
    timeout: 60_000,
  });
  await page.waitForTimeout(3_000);
  await page.screenshot({ path: path.join(OUT, 'live.png'), fullPage: true });

  await page.goto('/playback');
  await expect(page.getByRole('heading', { name: 'Playback', exact: true })).toBeVisible();
  await expect(page.locator('.recording-item').first()).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(6_000);
  await page.screenshot({ path: path.join(OUT, 'playback.png'), fullPage: true });

  await page.goto('/channels');
  await expect(page.getByRole('heading', { name: 'Channels', level: 1 })).toBeVisible();
  await expect(page.locator('.channel-card')).toHaveCount(4);
  await page.screenshot({ path: path.join(OUT, 'channels.png'), fullPage: true });

  await page.goto('/events');
  await expect(page.getByRole('heading', { name: 'Events', level: 1 })).toBeVisible();
  await expect(page.locator('.event-row').first()).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: path.join(OUT, 'events.png'), fullPage: true });

  await page.goto('/system');
  await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeVisible();
  await page.waitForTimeout(2_000);
  await page.screenshot({ path: path.join(OUT, 'system.png'), fullPage: true });

  // Dismiss the live warnings so the remaining panes show their own content.
  const dismiss = page.getByRole('button', { name: /Dismiss warning/ });
  while ((await dismiss.count()) > 0) {
    await dismiss.first().click();
  }

  await page.goto('/system/time');
  await expect(page.getByRole('heading', { name: 'Time', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Time zone' })).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'time.png'), fullPage: true });

  await page.goto('/system/network');
  await expect(page.getByRole('heading', { name: 'Network', level: 1 })).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'network.png'), fullPage: true });

  await page.goto('/system/storage');
  await expect(page.getByRole('heading', { name: 'Storage', level: 1 })).toBeVisible();
  await expect(page.getByText('Rolling: overwrite oldest footage')).toBeVisible({
    timeout: 60_000,
  });
  await page.screenshot({ path: path.join(OUT, 'storage.png'), fullPage: true });

  await page.goto('/system/audit');
  await expect(page.getByRole('heading', { name: 'Audit', level: 1 })).toBeVisible();
  await expect(page.locator('tbody tr').first()).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'audit.png'), fullPage: true });
});
