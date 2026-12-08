import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const CAPTURE = process.env.CAPTURE_WALKTHROUGH === '1';
const outDir = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-20');

/**
 * Captures the renamed product from the live container:
 *
 *   $env:CAPTURE_WALKTHROUGH='1'
 *   $env:PLAYWRIGHT_EXTERNAL_SERVER='1'
 *   $env:WEB_URL='http://127.0.0.1:3001'
 *   pnpm --filter web exec playwright test -c playwright.walkthrough.config.ts scripts/walkthroughs/walkthrough-brand.spec.ts
 *
 * The setup wizard is captured separately from the fresh container before the
 * stored configuration is written, because the auth project needs a configured
 * API to sign in.
 */
test.describe('Brand walkthrough capture', () => {
  test.skip(!CAPTURE, 'Set CAPTURE_WALKTHROUGH=1 to capture the walkthrough');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Walkthrough capture uses Chromium');
  test.setTimeout(180_000);

  test('captures the renamed dashboard, login, manifest, and offline shell', async ({
    page,
    browser,
  }) => {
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
    await expect(page.locator('.brand-mark.small')).toHaveText('HD');
    await expect(page.locator('.footer')).toContainText('Hikvision Dashboard');
    await page.waitForTimeout(1_000);
    await shoot('dashboard.png');

    const title = await page.title();
    const manifest = await page.evaluate(async () => {
      const response = await fetch('/manifest.webmanifest');
      return (await response.json()) as { name: string; short_name: string };
    });
    expect(title).toBe('Hikvision Dashboard');
    expect(manifest.name).toBe('Hikvision Dashboard');
    expect(manifest.short_name).toBe('HD NVR');

    await page.goto('/offline');
    await expect(page.getByRole('heading', { name: 'Dashboard offline' })).toBeVisible();
    await shoot('offline.png');

    const anonymous = await browser.newContext();
    const loginPage = await anonymous.newPage();
    await loginPage.setViewportSize({ width: 1440, height: 1000 });
    await loginPage.goto('/login');
    await expect(
      loginPage.getByRole('heading', { name: 'Sign in to the dashboard' }),
    ).toBeVisible();
    await expect(loginPage.locator('.brand-mark')).toHaveText('HD');
    await expect(loginPage.locator('.eyebrow')).toHaveText('Hikvision Dashboard');
    await loginPage.screenshot({ path: path.join(outDir, 'login.png'), fullPage: true });
    await anonymous.close();
    shots.push('login.png');

    await writeFile(
      path.join(outDir, 'capture.json'),
      `${JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          webUrl: process.env.WEB_URL,
          image: process.env.WALKTHROUGH_IMAGE ?? 'hikvision-dashboard:walkthrough',
          title,
          manifest,
          files: shots,
        },
        null,
        2,
      )}\n`,
    );
  });
});
