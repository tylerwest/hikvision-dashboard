import path from 'node:path';
import { expect, test } from '@playwright/test';

const OUT = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-17');

test.use({ viewport: { width: 1440, height: 1000 } });

test('capture the system overlays from the live container', async ({ page }) => {
  test.setTimeout(240_000);

  await page.goto('/channels');
  await expect(page.getByRole('heading', { name: 'Channels', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Edit channel' }).first().click();
  await page.getByRole('tab', { name: 'OSD' }).click();
  await expect(page.getByRole('heading', { name: 'OSD overlays' })).toBeVisible();

  const rows = page.getByRole('list', { name: 'Overlays' }).getByRole('button');
  await expect(rows).toHaveCount(10);
  await page.waitForFunction(() => {
    const image = document.querySelector<HTMLImageElement>('.osd-background');
    return image !== null && image.complete && image.naturalWidth > 0;
  });

  await rows.nth(0).click();
  await expect(page.getByRole('heading', { name: 'Editing date & time' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(OUT, 'date-time.png'), fullPage: true });

  await rows.nth(1).click();
  await expect(page.getByRole('heading', { name: 'Editing channel name' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(OUT, 'channel-name.png'), fullPage: true });
});
