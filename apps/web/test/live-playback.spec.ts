import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const run = promisify(execFile);

/** Playback media comes from the BFF's RTSP bridge, which needs a working API. */
async function apiReachable(request: APIRequestContext): Promise<boolean> {
  try {
    return (await request.get('/api/streams')).ok();
  } catch {
    return false;
  }
}

const credentialsMissing = !process.env.NVR_USER || !process.env.NVR_PASS;
const ffprobePath = process.env.FFPROBE_PATH ?? 'ffprobe';

interface RecordingItem {
  channel: number;
  start: string;
  end: string;
  codec: string;
  name: string;
  size: number;
  playbackUri: string;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function monthLabel(year: number, month: number): string {
  return `${MONTHS[month - 1]} ${year}`;
}

/** Absolute month index plus label, for steering the calendar without guessing. */
function parseMonthLabel(label: string): { index: number; label: string } | null {
  const match = /^([A-Za-z]+)\s+(\d{4})$/.exec(label.trim());
  if (!match) return null;
  const month = MONTHS.indexOf(match[1] as string);
  const year = Number(match[2]);
  if (month === -1 || !Number.isFinite(year)) return null;
  return { index: year * 12 + month, label: `${MONTHS[month]} ${year}` };
}

/**
 * Skip when the live device is unavailable for a developer run, but fail when
 * `REQUIRE_LIVE=1` is set so a stopped NVR cannot masquerade as a pass.
 */
function requireLiveOrSkip(condition: boolean, reason: string): void {
  if (condition) return;
  if (process.env.REQUIRE_LIVE === '1') {
    throw new Error(`REQUIRE_LIVE=1 but ${reason}`);
  }
  test.skip(true, reason);
}

async function deviceClock(page: Page): Promise<{ year: number; month: number; day: number }> {
  return page.evaluate(async () => {
    const response = await fetch('/api/health');
    if (!response.ok) throw new Error(`health failed: ${response.status}`);
    const health = (await response.json()) as { clock: { deviceTime: string } };
    const device = new Date(health.clock.deviceTime);
    return {
      year: device.getUTCFullYear(),
      month: device.getUTCMonth() + 1,
      day: device.getUTCDate(),
    };
  });
}

async function recordingDay(page: Page, year: number, month: number): Promise<number | null> {
  // The device occasionally answers an empty distribution while it is busy with
  // a download. Retry a couple of times; this is a search, not a login.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const days = await page.evaluate(
      async ({ year, month }) => {
        const response = await fetch(`/api/recordings/days?channel=1&year=${year}&month=${month}`, {
          cache: 'no-store',
        });
        if (!response.ok)
          throw new Error(`days failed: ${response.status} ${await response.text()}`);
        const doc = (await response.json()) as { days: number[] };
        return doc.days;
      },
      { year, month },
    );
    if (days.length > 0) return Math.max(...days);
    await page.waitForTimeout(2_000);
  }
  return null;
}

async function segmentsForDay(
  page: Page,
  year: number,
  month: number,
  day: number,
): Promise<RecordingItem[]> {
  const pad = (value: number) => String(value).padStart(2, '0');
  const start = `${year}-${pad(month)}-${pad(day)}T00:00:00Z`;
  const end = `${year}-${pad(month)}-${pad(day)}T23:59:59Z`;
  return page.evaluate(
    async ({ start, end }) => {
      const response = await fetch(
        `/api/recordings?channel=1&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
      );
      if (!response.ok) throw new Error(`search failed: ${response.status}`);
      const doc = (await response.json()) as { items: RecordingItem[] };
      return doc.items;
    },
    { start, end },
  );
}

async function videoState(page: Page) {
  return page
    .locator('video.playback-video')
    .first()
    .evaluate((element) => {
      const video = element as HTMLVideoElement;
      return {
        currentTime: video.currentTime,
        paused: video.paused,
        playbackRate: video.playbackRate,
        readyState: video.readyState,
        error: video.error ? `${video.error.code}: ${video.error.message}` : null,
        width: video.videoWidth,
        height: video.videoHeight,
        buffered: video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1) : 0,
      };
    });
}

async function ffprobeAvailable(): Promise<boolean> {
  try {
    await run(ffprobePath, ['-version']);
    return true;
  } catch {
    return false;
  }
}

async function ffprobeJson(path: string): Promise<{
  format?: { format_name?: string; duration?: string };
  streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>;
}> {
  const { stdout } = await run(ffprobePath, [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    path,
  ]);
  return JSON.parse(stdout) as Awaited<ReturnType<typeof ffprobeJson>>;
}

test.describe('Live playback and export', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Live playback runs on Chromium');

  test.beforeEach(() => {
    test.slow();
  });

  test('plays a current recording, seeks, steps, snapshots, and exports an MP4', async ({
    page,
    request,
  }) => {
    requireLiveOrSkip(!credentialsMissing, 'NVR_USER and NVR_PASS are required for the live test');
    requireLiveOrSkip(await apiReachable(request), 'the API is not reachable');
    requireLiveOrSkip(
      await ffprobeAvailable(),
      `ffprobe is not available at ${ffprobePath}; set FFPROBE_PATH for the export check`,
    );
    test.setTimeout(1_500_000);

    const requestUrls: string[] = [];
    const playbackPosts: string[] = [];
    let mediaRequests = 0;
    page.on('request', (request) => {
      requestUrls.push(request.url());
      if (request.url().endsWith('/api/playback') && request.method() === 'POST') {
        playbackPosts.push(request.postData() ?? '');
      }
      if (/\/api\/playback\/[^/]+\/media/.test(request.url())) mediaRequests += 1;
    });

    await page.goto('/playback');
    await expect(page.getByRole('heading', { name: 'Playback', exact: true })).toBeVisible();

    // The archive rotates; derive the month and day from the device and the
    // live search instead of hardcoding the research fixture.
    const device = await deviceClock(page);
    const day = await recordingDay(page, device.year, device.month);
    requireLiveOrSkip(day !== null, 'the current archive returned no recording days');
    const segments = await segmentsForDay(page, device.year, device.month, day as number);
    requireLiveOrSkip(segments.length > 0, 'the current archive returned no segments');

    const monthTitle = await page.locator('.calendar-month').textContent();
    const expectedMonth = monthLabel(device.year, device.month);
    if (monthTitle?.trim() !== expectedMonth) {
      // Walk to the device month, one month at a time, without guessing.
      for (let step = 0; step < 240; step += 1) {
        const current = parseMonthLabel(
          (await page.locator('.calendar-month').textContent()) ?? '',
        );
        if (current?.label === expectedMonth) break;
        if (!current) throw new Error('the calendar month label was not parseable');
        await page
          .getByRole('button', {
            name: current.index < device.year * 12 + device.month ? 'Next month' : 'Previous month',
          })
          .click();
      }
    }
    await expect(page.locator('.calendar-month')).toHaveText(expectedMonth);

    const cell = page.getByRole('gridcell', {
      name: new RegExp(`${expectedMonth} ${day}, has recordings`),
    });
    await expect(cell).toBeEnabled();
    // The screen opens on the newest recorded day; click only if the archive
    // answered with a different day than this run's search.
    if ((await cell.getAttribute('aria-pressed')) !== 'true') await cell.click();
    await expect(cell).toHaveAttribute('aria-pressed', 'true');

    const items = page.locator('.recording-item');
    await expect(items.first()).toBeVisible({ timeout: 60_000 });
    // The newest segment is selected on load, but the device is left free for
    // timeline previews until the operator presses Play.
    await expect(items.first()).toHaveAttribute('aria-pressed', 'true');

    // --- play -------------------------------------------------------------
    const playStartedAt = Date.now();
    // The selected segment is not opened until Play is pressed.
    if ((await page.locator('.transport-play').first().getAttribute('aria-label')) === 'Play') {
      await page.locator('.transport-play').first().click();
    }
    await expect
      .poll(() => videoState(page), { timeout: 60_000, message: 'the recording should start' })
      .toMatchObject({ paused: false });
    await expect
      .poll(() => videoState(page), { timeout: 60_000 })
      .toMatchObject({ currentTime: expect.any(Number) });
    await expect
      .poll(async () => (await videoState(page)).currentTime, { timeout: 60_000 })
      .toBeGreaterThan(0);
    const startSeconds = (Date.now() - playStartedAt) / 1_000;
    const afterPlay = await videoState(page);
    expect(afterPlay.error).toBeNull();
    expect(afterPlay.width).toBeGreaterThan(0);
    expect(afterPlay.height).toBeGreaterThan(0);
    console.log(
      `[live] segment ${segments[0]?.start} -> ${segments[0]?.end}, ` +
        `playback start ${startSeconds.toFixed(1)} s, ` +
        `video ${afterPlay.width}x${afterPlay.height}`,
    );
    // Documented in the project notes; the assertion keeps a regression obvious
    // without turning a slow device into a hard failure.
    expect(startSeconds, `playback start took ${startSeconds.toFixed(1)} s`).toBeLessThan(5);

    // --- uninterrupted playback -----------------------------------------
    // The MSE source buffer must not be allowed to outrun the playhead and
    // restart the segment every ~10 s.
    const mediaRequestsAtStart = mediaRequests;
    let previousTime = (await videoState(page)).currentTime;
    for (let elapsed = 0; elapsed < 30; elapsed += 2) {
      await page.waitForTimeout(2_000);
      const state = await videoState(page);
      expect(state.paused).toBe(false);
      expect(state.currentTime).toBeGreaterThanOrEqual(previousTime);
      expect(state.error).toBeNull();
      previousTime = state.currentTime;
    }
    expect(previousTime).toBeGreaterThan(20);
    expect(mediaRequests - mediaRequestsAtStart, 'the media source restarted').toBe(0);

    // --- seek ------------------------------------------------------------
    const clockBeforeSeek = await page.locator('.transport-clock').textContent();
    const seekStartedAt = Date.now();
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect
      .poll(async () => page.locator('.transport-clock').textContent(), { timeout: 60_000 })
      .not.toBe(clockBeforeSeek);
    await expect
      .poll(async () => (await videoState(page)).currentTime, { timeout: 60_000 })
      .toBeGreaterThan(0);
    const seekSeconds = (Date.now() - seekStartedAt) / 1_000;
    console.log(`[live] seek ${seekSeconds.toFixed(1)} s`);
    // Stream copy is keyframe-aligned; 1-4 s is expected on this firmware.
    expect(seekSeconds, `seek took ${seekSeconds.toFixed(1)} s`).toBeLessThan(5);
    expect(playbackPosts.length).toBeGreaterThanOrEqual(2);
    // Seeking restarts the source at a new timestamp rather than reusing it.
    expect(playbackPosts[1]).not.toBe(playbackPosts[0]);

    // --- timeline drag ---------------------------------------------------
    const track = page.locator('.timeline-track');
    await track.scrollIntoViewIfNeeded();
    const trackBox = await track.boundingBox();
    if (!trackBox) throw new Error('timeline is not visible');
    const clockBeforeDrag = await page.locator('.transport-clock').textContent();
    const postsBeforeDrag = playbackPosts.length;
    const dragY = trackBox.y + trackBox.height - 6;
    await page.mouse.move(trackBox.x + trackBox.width * 0.25, dragY);
    await page.mouse.down();
    await page.mouse.move(trackBox.x + trackBox.width * 0.7, dragY, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => playbackPosts.length, { timeout: 60_000 }).toBe(postsBeforeDrag + 1);
    await expect
      .poll(async () => page.locator('.transport-clock').textContent(), { timeout: 60_000 })
      .not.toBe(clockBeforeDrag);

    // --- timeline click --------------------------------------------------
    // Clicking inside the first timeline bar seeks to that time; the POST
    // carries `segmentStart` so the bridge trims from the segment start.
    const firstBar = await page.locator('.timeline-segment').first().boundingBox();
    if (firstBar) {
      const postsBeforeClick = playbackPosts.length;
      await page.mouse.click(firstBar.x + firstBar.width * 0.4, firstBar.y + firstBar.height / 2);
      await expect.poll(() => playbackPosts.length, { timeout: 60_000 }).toBe(postsBeforeClick + 1);
      const posted = JSON.parse(playbackPosts[playbackPosts.length - 1] ?? '{}') as {
        start?: string;
        segmentStart?: string;
      };
      expect(posted.segmentStart).toBeTruthy();
      expect(Date.parse(posted.start ?? '')).toBeGreaterThan(Date.parse(posted.segmentStart ?? ''));
      console.log(`[live] timeline click ${posted.start} in segment ${posted.segmentStart}`);
    }

    // --- rates -----------------------------------------------------------
    const speed = page.getByLabel('Playback speed');
    for (const rate of [0.5, 2, 4, 8, 16, 1]) {
      await speed.selectOption(String(rate));
      await expect
        .poll(async () => (await videoState(page)).playbackRate, { timeout: 15_000 })
        .toBe(rate);
    }

    // --- segment skip ----------------------------------------------------
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    const nextSegment = page.getByRole('button', { name: 'Next segment' });
    const segmentCount = await page.locator('.recording-item').count();
    if (segmentCount > 1) {
      // Open the oldest segment so a newer neighbour exists for Next, then
      // pause; Next is then always enabled and must open the next segment.
      const postsBeforeOpen = playbackPosts.length;
      await page.locator('.recording-item').last().click();
      await expect.poll(() => playbackPosts.length, { timeout: 60_000 }).toBe(postsBeforeOpen + 1);
      await page.getByRole('button', { name: 'Pause', exact: true }).click();
      await expect(nextSegment).toBeEnabled();
      const postsBeforeStep = playbackPosts.length;
      const clockBeforeStep = await page.locator('.transport-clock').textContent();
      await nextSegment.click();
      await expect.poll(() => playbackPosts.length, { timeout: 30_000 }).toBe(postsBeforeStep + 1);
      await expect
        .poll(async () => page.locator('.transport-clock').textContent(), { timeout: 60_000 })
        .not.toBe(clockBeforeStep);
    } else {
      // A single-segment day sits at both edges: Next is explicitly disabled.
      await expect(nextSegment).toBeDisabled();
    }

    // --- snapshot --------------------------------------------------------
    const snapshotDownload = page.waitForEvent('download', { timeout: 60_000 });
    await page.getByRole('button', { name: 'Snapshot current frame' }).click();
    const snapshot = await snapshotDownload;
    expect(snapshot.suggestedFilename()).toMatch(/^channel\d+_.*\.jpg$/);
    const snapshotPath = await snapshot.path();
    expect(snapshotPath).toBeTruthy();
    const jpeg = await readFile(snapshotPath as string);
    expect(jpeg.length).toBeGreaterThan(2_000);
    expect(jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(jpeg.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));

    // --- full-segment download -------------------------------------------
    const exportDownload = page.waitForEvent('download', { timeout: 1_300_000 });
    await page
      .getByRole('button', { name: /Download segment CH 1/ })
      .first()
      .click();
    await expect(page.locator('.export-status')).toHaveText('succeeded', {
      timeout: 1_200_000,
    });
    const exported = await exportDownload;
    expect(exported.suggestedFilename()).toMatch(/^channel\d+_\d{8}T\d{6}Z\.mp4$/);
    const exportPath = await exported.path();
    expect(exportPath).toBeTruthy();

    const probe = await ffprobeJson(exportPath as string);
    const videoStream = probe.streams?.find((stream) => stream.codec_type === 'video');
    expect(probe.format?.format_name).toMatch(/mp4/);
    expect(videoStream?.codec_name).toBe('h264');
    expect(Number(probe.format?.duration ?? 0)).toBeGreaterThan(5);
    expect(videoStream?.width).toBeGreaterThan(0);
    console.log(
      `[live] export ${probe.format?.format_name} ${videoStream?.codec_name} ` +
        `${videoStream?.width}x${videoStream?.height} ${probe.format?.duration} s`,
    );

    // The browser never receives a device URL or a password.
    for (const url of requestUrls) {
      expect(url).not.toContain(process.env.NVR_PASS as string);
      expect(url).not.toContain('rtsp://');
    }
  });
});
