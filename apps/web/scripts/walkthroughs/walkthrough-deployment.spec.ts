import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const CAPTURE = process.env.CAPTURE_WALKTHROUGH === '1';
const outDir = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-22');

/**
 * Captures the configured dashboard from the Unraid-equivalent container:
 *
 *   $env:CAPTURE_WALKTHROUGH='1'
 *   $env:PLAYWRIGHT_EXTERNAL_SERVER='1'
 *   $env:WEB_URL='http://127.0.0.1:3001'
 *   pnpm --filter web exec playwright test -c playwright.walkthrough.config.ts scripts/walkthroughs/walkthrough-deployment.spec.ts
 *
 * The fresh-volume setup screen is captured separately before the wizard is
 * completed, because the auth project needs a configured API to sign in.
 */
test.describe('Deployment walkthrough capture', () => {
  test.skip(!CAPTURE, 'Set CAPTURE_WALKTHROUGH=1 to capture the walkthrough');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Walkthrough capture uses Chromium');
  test.setTimeout(180_000);

  test('captures the configured dashboard and deployment settings', async ({ page }) => {
    await mkdir(outDir, { recursive: true });
    const shots: string[] = [];
    const shoot = async (name: string, fullPage = true) => {
      await page.screenshot({ path: path.join(outDir, name), fullPage });
      shots.push(name);
    };

    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Live', level: 1 })).toBeVisible();
    await expect(page.locator('.sidebar-product')).toHaveText('Hikvision Dashboard');
    await page.waitForTimeout(1_000);
    await shoot('dashboard.png');

    await page.goto('/system/configuration');
    await expect(page.getByRole('heading', { name: 'Configuration', level: 1 })).toBeVisible();
    await expect(page.getByLabel('NVR address')).not.toHaveValue('');
    await page.waitForTimeout(500);
    await shoot('configuration.png');

    await page.goto('/system');
    await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeVisible();
    await page.waitForTimeout(1_000);
    await shoot('system.png');

    await writeFile(
      path.join(outDir, 'capture.json'),
      `${JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          webUrl: process.env.WEB_URL,
          image: process.env.WALKTHROUGH_IMAGE ?? 'hikvision-dashboard:walkthrough',
          files: shots,
        },
        null,
        2,
      )}\n`,
    );
  });
});
