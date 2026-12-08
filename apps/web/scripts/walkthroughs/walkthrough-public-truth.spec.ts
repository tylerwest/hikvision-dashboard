import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const CAPTURE = process.env.CAPTURE_WALKTHROUGH === '1';
const WARNING_ONLY = process.env.WALKTHROUGH_ONLY === 'warning';
const outDir = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-29');

/**
 * Captures Phase 29 from the live container:
 *
 *   $env:CAPTURE_WALKTHROUGH='1'
 *   $env:PLAYWRIGHT_EXTERNAL_SERVER='1'
 *   $env:WEB_URL='http://127.0.0.1:3001'
 *   pnpm --filter web exec playwright test -c playwright.walkthrough.config.ts scripts/walkthroughs/walkthrough-public-truth.spec.ts
 *
 * The warning capture is a second pass with `WALKTHROUGH_ONLY=warning`, run
 * while go2rtc is stopped in the container so the media warning is real.
 */
test.describe('Public truth walkthrough capture', () => {
  test.skip(!CAPTURE, 'Set CAPTURE_WALKTHROUGH=1 to capture the walkthrough');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Walkthrough capture uses Chromium');
  test.setTimeout(180_000);

  test('captures the changed pages', async ({ page }) => {
    test.skip(WARNING_ONLY, 'Warning-only pass');

    await mkdir(outDir, { recursive: true });
    const shots: string[] = [];
    const shoot = async (name: string, fullPage = true) => {
      await page.screenshot({ path: path.join(outDir, name), fullPage });
      shots.push(name);
    };
    const headings: string[] = [];

    await page.setViewportSize({ width: 1440, height: 1000 });

    for (const [route, name, heading] of [
      ['/', 'live.png', 'Live'],
      ['/events', 'events.png', 'Events'],
      ['/playback', 'playback.png', 'Playback'],
      ['/system', 'system.png', 'System'],
      ['/channels', 'channels.png', 'Channels'],
    ] as const) {
      await page.goto(route);
      await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
      expect(await page.locator('.eyebrow').count()).toBe(0);
      headings.push(heading);
      await page.waitForTimeout(1_000);
      await shoot(name);
    }

    await page.goto('/system');
    const warnings = await page
      .locator('.warning-panel')
      .first()
      .innerText({ timeout: 5_000 })
      .catch(() => 'no warnings feed');

    await writeFile(
      path.join(outDir, 'capture.json'),
      `${JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          webUrl: process.env.WEB_URL,
          image: process.env.WALKTHROUGH_IMAGE ?? 'hikvision-dashboard:phase29',
          headings,
          warnings,
          files: shots,
        },
        null,
        2,
      )}\n`,
    );
  });

  test('captures the live media warning', async ({ page }) => {
    test.skip(!WARNING_ONLY, 'Set WALKTHROUGH_ONLY=warning while go2rtc is stopped');

    await mkdir(outDir, { recursive: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/system');

    const banner = page.locator('.warning-panel');
    await expect(banner).toContainText('Live and playback media is unreachable', {
      timeout: 90_000,
    });
    await page.screenshot({ path: path.join(outDir, 'system-media-warning.png'), fullPage: true });
  });
});
