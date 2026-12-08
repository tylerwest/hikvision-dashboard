import path from 'node:path';
import { expect, test } from '@playwright/test';

const OUT = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-19');

test.use({ viewport: { width: 1440, height: 1000 } });

test('capture the configuration pane from the live container', async ({ page }) => {
  test.setTimeout(180_000);

  await page.goto('/system/configuration');
  await expect(page.getByRole('heading', { name: 'Configuration', level: 1 })).toBeVisible();
  await expect(page.getByLabel('NVR address')).not.toHaveValue('');
  await page.waitForTimeout(1_000);
  await page.screenshot({ path: path.join(OUT, 'configuration.png'), fullPage: true });

  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByText('Connection succeeded.')).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: path.join(OUT, 'configuration-tested.png'), fullPage: true });

  await page.goto('/system');
  await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeVisible();
  const nav = page.getByRole('link', { name: 'Configuration' });
  await expect(nav).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'system-nav.png'), fullPage: true });
});
