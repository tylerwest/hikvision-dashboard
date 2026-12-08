import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const CAPTURE = process.env.CAPTURE_WALKTHROUGH === '1';
const outDir = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-21');

/**
 * Captures the timeline drag timestamp from the live container:
 *
 *   $env:CAPTURE_WALKTHROUGH='1'
 *   $env:PLAYWRIGHT_EXTERNAL_SERVER='1'
 *   $env:API_ORIGIN='http://127.0.0.1:3001'
 *   $env:WEB_URL='http://127.0.0.1:3001'
 *   pnpm --filter web exec playwright test -c playwright.walkthrough.config.ts scripts/walkthroughs/walkthrough-timeline.spec.ts
 */
test.describe('Timeline walkthrough capture', () => {
  test.skip(!CAPTURE, 'Set CAPTURE_WALKTHROUGH=1 to capture the walkthrough');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Walkthrough capture uses Chromium');
  test.setTimeout(180_000);

  test('captures the drag timestamp and the released seek', async ({ page }) => {
    await mkdir(outDir, { recursive: true });
    const shots: string[] = [];
    const shoot = async (name: string) => {
      await page.screenshot({ path: path.join(outDir, name), fullPage: true });
      shots.push(name);
    };
    const shootTimeline = async (name: string) => {
      await page.locator('.playback-timeline').screenshot({ path: path.join(outDir, name) });
      shots.push(name);
    };

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/playback');
    await expect(page.getByRole('heading', { name: 'Playback', level: 1 })).toBeVisible();
    const track = page.locator('.timeline-track');
    await expect(track).toBeVisible();
    // Give the calendar, segment search, and player a moment to settle.
    await page.waitForTimeout(2_000);

    const reset = page.getByRole('button', { name: 'Reset' });
    if (await reset.isEnabled()) await reset.click();
    await page.waitForTimeout(500);
    await shoot('playback.png');

    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    if (!box) throw new Error('timeline is not visible');
    const y = box.y + box.height / 2;

    // Drag inside the recorded morning block so the release lands on a real
    // segment, then visit the right edge to prove the pill is not clipped.
    await page.mouse.move(box.x + box.width * 0.2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.4, y, { steps: 12 });

    const label = page.locator('.timeline-drag-time');
    await expect(label).toBeVisible();
    const dragged = (await label.textContent())?.trim() ?? '';
    expect(dragged).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    await shoot('drag-time.png');
    await shootTimeline('timeline-drag.png');

    await page.mouse.move(box.x + box.width * 0.98, y, { steps: 8 });
    await expect(label).toBeVisible();
    const labelBox = await label.boundingBox();
    if (!labelBox) throw new Error('drag timestamp is not visible');
    expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(box.x + box.width);
    const edgeTime = (await label.textContent())?.trim() ?? '';
    await shoot('drag-edge.png');
    await shootTimeline('timeline-edge.png');

    // Release on a recorded time again; the player seeks to the displayed time.
    await page.mouse.move(box.x + box.width * 0.4, y, { steps: 8 });
    const releasedTime = (await label.textContent())?.trim() ?? '';
    await page.mouse.up();
    await expect(label).toHaveCount(0);
    // Wait for the reopened source to show a frame before the capture; the
    // seek itself is already visible in the transport clock.
    const video = page.locator('video.playback-video');
    try {
      await expect
        .poll(() => video.evaluate((element) => (element as HTMLVideoElement).readyState), {
          timeout: 20_000,
        })
        .toBeGreaterThanOrEqual(2);
    } catch {
      // Capture the settled controls even if the headless decoder stays blank.
    }
    await page.waitForTimeout(1_000);
    await shoot('released.png');
    await shootTimeline('timeline-released.png');

    await writeFile(
      path.join(outDir, 'capture.json'),
      `${JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          webUrl: process.env.WEB_URL,
          image: process.env.WALKTHROUGH_IMAGE ?? 'hikvision-dashboard:walkthrough',
          recordings: await page.locator('.recording-item').count(),
          dragged,
          edgeTime,
          releasedTime,
          files: shots,
        },
        null,
        2,
      )}\n`,
    );
  });
});
