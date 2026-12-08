import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const CAPTURE = process.env.CAPTURE_WALKTHROUGH === '1';
const outDir = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-14/shots');

async function videoState(page: Page) {
  return page
    .locator('video.playback-video')
    .first()
    .evaluate((element) => {
      const video = element as HTMLVideoElement;
      return { currentTime: video.currentTime, paused: video.paused };
    });
}

/** Wait until the new source has decoded a frame, not just started loading. */
async function waitForFrame(page: Page) {
  await page.waitForTimeout(750);
  await expect
    .poll(
      () =>
        page
          .locator('video.playback-video')
          .first()
          .evaluate((element) => (element as HTMLVideoElement).readyState >= 2),
      { timeout: 90_000 },
    )
    .toBe(true);
}

/**
 * Captures the playback navigation walkthrough from the live container:
 *
 *   $env:CAPTURE_WALKTHROUGH='1'
 *   $env:PLAYWRIGHT_EXTERNAL_SERVER='1'
 *   $env:WEB_URL='http://127.0.0.1:3001'
 *   pnpm --filter web exec playwright test -c playwright.walkthrough.config.ts scripts/walkthroughs/walkthrough-playback-navigation.spec.ts
 */
test.describe('Playback navigation walkthrough capture', () => {
  test.skip(!CAPTURE, 'Set CAPTURE_WALKTHROUGH=1 to capture the walkthrough');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Walkthrough capture uses Chromium');
  test.setTimeout(900_000);

  test('captures the default day, ten-second skips, and a timeline click', async ({ page }) => {
    await mkdir(outDir, { recursive: true });
    const shots: string[] = [];
    const shoot = async (name: string) => {
      await page.screenshot({ path: path.join(outDir, name), fullPage: true });
      shots.push(name);
    };
    const posts: Array<{ start?: string; segmentStart?: string }> = [];
    let mediaRequests = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/api/playback') && request.method() === 'POST') {
        posts.push(JSON.parse(request.postData() ?? '{}'));
      }
      if (/\/api\/playback\/[^/]+\/media/.test(request.url())) mediaRequests += 1;
    });

    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto('/playback');
    await expect(page.getByRole('heading', { name: 'Playback', exact: true })).toBeVisible();

    // No calendar click: the device's current day is already selected.
    const selectedDay = page.locator('.calendar-day[aria-pressed="true"]');
    await expect(selectedDay).toHaveCount(1);
    await expect(page.locator('.recording-item').first()).toBeVisible({ timeout: 90_000 });
    await page.waitForTimeout(1_000);
    await shoot('01-current-day-selected.png');
    const dayLabel = ((await selectedDay.textContent()) ?? '').trim();
    const monthLabel = ((await page.locator('.calendar-month').textContent()) ?? '').trim();

    // Start playback at the segment start.
    await page.locator('.transport-play').first().click();
    await expect
      .poll(() => videoState(page), { timeout: 90_000, message: 'the recording should start' })
      .toMatchObject({ paused: false });
    await waitForFrame(page);
    await page.waitForTimeout(2_000);
    await shoot('02-playing.png');
    const clockAtPlay = ((await page.locator('.transport-clock').textContent()) ?? '').trim();
    const startPost = posts[0];

    // +10 s: the picture and clock move ten seconds, not back to the start.
    const mediaBeforeSkip = mediaRequests;
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => mediaRequests, { timeout: 90_000 }).toBe(mediaBeforeSkip + 1);
    await waitForFrame(page);
    await page.waitForTimeout(2_000);
    await shoot('03-forward-10s.png');
    const clockAfterForward = ((await page.locator('.transport-clock').textContent()) ?? '').trim();
    const forwardPost = posts[1];

    // −10 s returns to the earlier position.
    await page.getByRole('button', { name: 'Back 10 seconds' }).click();
    await expect.poll(() => mediaRequests, { timeout: 90_000 }).toBe(mediaBeforeSkip + 2);
    await waitForFrame(page);
    await page.waitForTimeout(2_000);
    await shoot('04-back-10s.png');
    const clockAfterBack = ((await page.locator('.transport-clock').textContent()) ?? '').trim();
    const backPost = posts[2];

    // Click 40% into the newest timeline bar: the source starts at that time.
    const bar = await page.locator('.timeline-segment').first().boundingBox();
    if (!bar) throw new Error('timeline bar is not visible');
    const mediaBeforeClick = mediaRequests;
    await page.mouse.click(bar.x + bar.width * 0.4, bar.y + bar.height / 2);
    await expect.poll(() => mediaRequests, { timeout: 90_000 }).toBe(mediaBeforeClick + 1);
    await waitForFrame(page);
    await page.waitForTimeout(2_000);
    await shoot('05-timeline-click.png');
    const clockAfterClick = ((await page.locator('.transport-clock').textContent()) ?? '').trim();
    const clickPost = posts[posts.length - 1];

    await writeFile(
      path.join(outDir, 'capture.json'),
      `${JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          webUrl: process.env.WEB_URL,
          image: process.env.WALKTHROUGH_IMAGE ?? 'hikvision-dashboard:walkthrough',
          defaultDay: { monthLabel, day: dayLabel },
          playback: {
            clockAtPlay,
            clockAfterForward,
            clockAfterBack,
            clockAfterClick,
            startPost,
            forwardPost,
            backPost,
            clickPost,
            mediaRequests,
          },
          files: shots,
        },
        null,
        2,
      )}\n`,
    );
  });
});
