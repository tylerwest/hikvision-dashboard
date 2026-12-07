import path from 'node:path';
import { expect, test } from '@playwright/test';

const OUT = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-18');

test.use({ viewport: { width: 1440, height: 1000 } });

test('capture the current operator panes from the live container', async ({ page }) => {
  test.setTimeout(300_000);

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
  await page
    .locator('.event-row')
    .first()
    .waitFor({ timeout: 60_000 })
    .catch(() => {});
  await page.screenshot({ path: path.join(OUT, 'events.png'), fullPage: true });

  await page.goto('/system');
  await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeVisible();
  await page.waitForTimeout(2_000);
  await page.screenshot({ path: path.join(OUT, 'system.png'), fullPage: true });

  await page.goto('/system/audit');
  await expect(page.getByRole('heading', { name: 'Audit', level: 1 })).toBeVisible();
  await page
    .locator('tbody tr')
    .first()
    .waitFor({ timeout: 60_000 })
    .catch(() => {});
  await page.screenshot({ path: path.join(OUT, 'audit.png'), fullPage: true });
});
