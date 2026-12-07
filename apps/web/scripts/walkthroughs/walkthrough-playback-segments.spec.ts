import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const CAPTURE = process.env.CAPTURE_WALKTHROUGH === '1';
const outDir = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-13/shots');

async function videoState(page: Page) {
  return page
    .locator('video.playback-video')
    .first()
    .evaluate((element) => {
      const video = element as HTMLVideoElement;
      return { currentTime: video.currentTime, paused: video.paused };
    });
}

/**
 * Captures the playback segment walkthrough from the live container:
 *
 *   $env:CAPTURE_WALKTHROUGH='1'
 *   $env:PLAYWRIGHT_EXTERNAL_SERVER='1'
 *   $env:WEB_URL='http://127.0.0.1:3001'
 *   pnpm --filter web exec playwright test -c playwright.walkthrough.config.ts scripts/walkthroughs/walkthrough-playback-segments.spec.ts
 */
test.describe('Playback segment walkthrough capture', () => {
  test.skip(!CAPTURE, 'Set CAPTURE_WALKTHROUGH=1 to capture the walkthrough');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Walkthrough capture uses Chromium');
  test.setTimeout(1_500_000);

  test('captures newest-first segments, a stable player, timeline seek, and download', async ({
    page,
  }) => {
    await mkdir(outDir, { recursive: true });
    const shots: string[] = [];
    const shoot = async (name: string, fullPage = true) => {
      await page.screenshot({ path: path.join(outDir, name), fullPage });
      shots.push(name);
    };

    let mediaRequests = 0;
    page.on('request', (request) => {
      if (/\/api\/playback\/[^/]+\/media/.test(request.url())) mediaRequests += 1;
    });

    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto('/playback');
    await expect(page.getByRole('heading', { name: 'Playback', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Latest' }).click();
    await expect(page.locator('.recording-item').first()).toBeVisible({ timeout: 90_000 });

    const segments = page.locator('.recording-item');
    const firstLabel = (await segments.first().textContent()) ?? '';
    const secondLabel =
      (await segments
        .nth(1)
        .textContent()
        .catch(() => '')) ?? '';
    const trackBox = await page.locator('.timeline-track').boundingBox();
    const barBoxes = await page.locator('.timeline-segment').evaluateAll((nodes) =>
      nodes.map((node) => {
        const element = node as HTMLElement;
        return { width: element.getBoundingClientRect().width };
      }),
    );
    await page.waitForTimeout(1_000);
    await shoot('01-segments-newest-first.png');

    // The player must run without restarting for 30 seconds.
    await page.locator('.transport-play').first().click();
    await expect
      .poll(() => videoState(page), { timeout: 90_000, message: 'the recording should start' })
      .toMatchObject({ paused: false });
    const mediaRequestsAtStart = mediaRequests;
    const startTime = (await videoState(page)).currentTime;
    await page.waitForTimeout(30_000);
    const afterPlay = await videoState(page);
    const restarts = mediaRequests - mediaRequestsAtStart;
    await shoot('02-playing-30s.png');

    // Drag across the timeline and record the moved clock.
    const clockBeforeDrag = await page.locator('.transport-clock').textContent();
    const dragBox = await page.locator('.timeline-track').boundingBox();
    if (!dragBox) throw new Error('timeline is not visible');
    await page.locator('.timeline-track').scrollIntoViewIfNeeded();
    const y = dragBox.y + dragBox.height - 6;
    await page.mouse.move(dragBox.x + dragBox.width * 0.2, y);
    await page.mouse.down();
    await page.mouse.move(dragBox.x + dragBox.width * 0.75, y, { steps: 10 });
    await page.mouse.up();
    await expect
      .poll(() => page.locator('.transport-clock').textContent(), { timeout: 90_000 })
      .not.toBe(clockBeforeDrag);
    const clockAfterDrag = await page.locator('.transport-clock').textContent();
    await page.waitForTimeout(2_000);
    await shoot('03-timeline-drag.png');

    // Download the whole newest segment; wait for the queued export.
    await page.mouse.move(10, 10);
    const downloadPromise = page.waitForEvent('download', { timeout: 1_300_000 });
    await page
      .getByRole('button', { name: /Download segment/ })
      .first()
      .click();
    await expect(page.locator('.export-status')).toHaveText('succeeded', {
      timeout: 1_200_000,
    });
    const download = await downloadPromise;
    const downloadPath = await download.path();
    const downloadBytes = downloadPath ? (await stat(downloadPath)).size : null;
    await shoot('04-download-succeeded.png');

    await writeFile(
      path.join(outDir, 'capture.json'),
      `${JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          webUrl: process.env.WEB_URL,
          image: process.env.WALKTHROUGH_IMAGE ?? 'hikvision-dashboard:walkthrough',
          firstSegment: firstLabel.trim(),
          secondSegment: secondLabel.trim(),
          trackWidth: trackBox?.width ?? null,
          barWidths: barBoxes.map((bar) => Math.round(bar.width)),
          playback: {
            startSeconds: startTime,
            after30Seconds: afterPlay.currentTime,
            mediaRequestsDuring30s: restarts,
          },
          drag: { clockBeforeDrag, clockAfterDrag },
          download: {
            filename: download.suggestedFilename(),
            bytes: downloadBytes,
          },
          files: shots,
        },
        null,
        2,
      )}\n`,
    );
  });
});
