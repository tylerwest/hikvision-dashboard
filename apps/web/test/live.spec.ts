import { readFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const username = process.env.NVR_USER;
const password = process.env.NVR_PASS;
const go2rtcUrl = (process.env.GO2RTC_PUBLIC_URL ?? 'http://127.0.0.1:1984').replace(/\/+$/, '');
const credentialsMissing = !username || !password;

/**
 * Firefox logs an ICE failure while probing WebRTC, then plays through MSE. The
 * fallback is the designed behaviour, so that browser message is not a test
 * failure. Every other console error still is.
 */
const EXPECTED_CONSOLE_NOISE = [/WebRTC: ICE failed/i];

interface Go2rtcConsumer {
  id?: number;
  format_name?: string;
}

async function consumersOf(request: APIRequestContext, stream: string): Promise<Go2rtcConsumer[]> {
  const doc = (await (await request.get(`${go2rtcUrl}/api/streams`)).json()) as Record<
    string,
    { consumers?: Go2rtcConsumer[] }
  >;
  return doc[stream]?.consumers ?? [];
}

async function browserSupportsVideoTransport(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const video = document.createElement('video');
    const hasRtc = typeof RTCPeerConnection !== 'undefined';
    const hasMse =
      typeof MediaSource !== 'undefined' &&
      (MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"') ||
        MediaSource.isTypeSupported('video/mp4; codecs="avc1.4D001E"') ||
        MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"'));
    const hasNativeHls = video.canPlayType('application/vnd.apple.mpegurl') !== '';
    return hasRtc || hasMse || hasNativeHls;
  });
}

async function go2rtcReachable(request: APIRequestContext): Promise<boolean> {
  try {
    return (await request.get(`${go2rtcUrl}/api/streams`)).ok();
  } catch {
    return false;
  }
}

async function currentTime(page: Page, channelId: number): Promise<number> {
  return page
    .locator(`[data-channel-id="${channelId}"] video`)
    .evaluate((video) => (video as HTMLVideoElement).currentTime);
}

function jpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;

  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1]!;
    const length = buffer.readUInt16BE(offset + 2);
    // SOF0..SOF15 except DHT (C4), JPG (C8), and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  return null;
}

/**
 * Skip when live infrastructure is missing for a developer run, but fail when
 * `REQUIRE_LIVE=1` is set. Gate/CI runs use that flag so a stopped go2rtc or an
 * offline camera cannot masquerade as a passing suite.
 */
function requireLiveOrSkip(condition: boolean, reason: string): void {
  if (condition) return;
  if (process.env.REQUIRE_LIVE === '1') {
    throw new Error(`REQUIRE_LIVE=1 but ${reason}`);
  }
  test.skip(true, reason);
}

test.beforeEach(() => {
  test.slow();
});

test('live grid plays both online channels, swaps fullscreen to main, and downloads a JPEG', async ({
  page,
  request,
}) => {
  requireLiveOrSkip(!credentialsMissing, 'NVR_USER and NVR_PASS are required for the live test');

  const go2rtcReady = await go2rtcReachable(request);
  requireLiveOrSkip(go2rtcReady, `go2rtc is not reachable at ${go2rtcUrl}`);

  const consoleErrors: string[] = [];
  const requestUrls: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(error.message));
  page.on('request', (request) => requestUrls.push(request.url()));

  await page.goto('/');
  test.skip(
    !(await browserSupportsVideoTransport(page)),
    'this browser runtime lacks WebRTC, H.264 MediaSource, and native HLS support',
  );

  const channels = await page.evaluate(async () => {
    const response = await fetch('/api/channels');
    return response.json() as Promise<
      Array<{
        id: number;
        name: string;
        online: boolean;
        streams: { main: string | null; sub: string | null };
        snapshotUrl: string;
      }>
    >;
  });
  const online = channels.filter((channel) => channel.online);
  const offline = channels.filter((channel) => !channel.online);
  requireLiveOrSkip(online.length >= 2, 'the reference live test needs two online channels');

  // test/auth.setup.ts authenticated once; every project reuses that session so
  // the NVR is not asked to authenticate again here.
  await expect(page.getByRole('heading', { name: 'Live', exact: true })).toBeVisible();

  // The health strip summarises the device above the grid.
  const healthStrip = page.locator('.health-strip');
  await expect(healthStrip).toContainText('Device');
  await expect(healthStrip).toContainText('Channels');
  await expect(healthStrip).toContainText(`${online.length} / ${channels.length} online`);

  // Offline slots keep their place in the grid and never create a player.
  for (const channel of offline) {
    const tile = page.locator(`[data-channel-id="${channel.id}"]`);
    await expect(tile).toHaveAttribute('data-state', 'offline');
    await expect(tile.getByText('Offline', { exact: true })).toBeVisible();
    await expect(tile.locator('video')).toHaveCount(0);
  }

  await expect(page.getByRole('heading', { name: 'Live view' })).toHaveCount(1);

  // Both online tiles must reach a playing transport.
  for (const channel of online.slice(0, 2)) {
    const tile = page.locator(`[data-channel-id="${channel.id}"]`);
    await expect(tile).toHaveAttribute('data-state', 'playing', { timeout: 30_000 });
    await expect(tile).toHaveAttribute('data-source', 'sub');
    await expect(tile).toHaveAttribute('data-transport', /webrtc|mse|hls/);

    await expect
      .poll(() => currentTime(page, channel.id), {
        message: `${channel.name} should advance its video clock`,
        timeout: 30_000,
      })
      .toBeGreaterThan(0);
  }

  // The player must not use a plugin host.
  expect(await page.locator('object, embed').count()).toBe(0);

  const focused = online[0]!;
  const tile = page.locator(`[data-channel-id="${focused.id}"]`);

  // Focus is visible in the toolbar and highlighted on the tile.
  await tile.click();
  await expect(page.locator('.live-focus')).toContainText(focused.name);
  await expect(tile).toHaveClass(/tile-focused/);

  // Fullscreen swaps the tile to the main stream, and exiting swaps back.
  const fullscreenEnabled = await page.evaluate(() => document.fullscreenEnabled);
  if (fullscreenEnabled) {
    await tile.getByRole('button', { name: 'Fullscreen' }).click();
    await expect(tile).toHaveAttribute('data-source', 'main', { timeout: 20_000 });
    await expect(tile).toHaveAttribute('data-state', 'playing', { timeout: 30_000 });

    await tile.getByRole('button', { name: 'Exit' }).click();
    await expect(tile).toHaveAttribute('data-source', 'sub', { timeout: 20_000 });
    await expect(tile).toHaveAttribute('data-state', 'playing', { timeout: 30_000 });
  }

  // Snapshot is proxied by the API and downloaded as a JPEG.
  const downloadPromise = page.waitForEvent('download', { timeout: 20_000 });
  await tile.getByRole('button', { name: 'Snapshot' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.jpg$/);
  expect(download.suggestedFilename()).toContain(focused.name.trim().replace(/[^\w-]+/g, '-'));

  const path = await download.path();
  expect(path).toBeTruthy();
  const buffer = await readFile(path as string);
  expect(buffer.length).toBeGreaterThan(1_000);
  expect(buffer.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  const dimensions = jpegDimensions(buffer);
  expect(dimensions).toEqual({ width: 1920, height: 1080 });

  await expect(page.getByRole('status')).toContainText('Downloaded');

  // Stopping a tile releases the go2rtc consumer backing its active transport;
  // starting resumes live playback. Firefox leaves a failed WebRTC probe's
  // consumer behind until its ICE timeout, so track the newest consumer (the
  // one the playing tile created) rather than requiring the stream to be empty.
  const subStream = focused.streams.sub;
  expect(subStream).toBeTruthy();
  const activeConsumer = (await consumersOf(request, subStream as string)).reduce<
    Go2rtcConsumer | undefined
  >(
    (newest, consumer) => ((consumer.id ?? -1) > (newest?.id ?? -1) ? consumer : newest),
    undefined,
  );
  expect(activeConsumer?.id, 'the playing tile should have a go2rtc consumer').toBeDefined();

  await tile.getByRole('button', { name: 'Stop' }).click();
  await expect(tile).toHaveAttribute('data-state', 'stopped');
  await expect
    .poll(async () =>
      (await consumersOf(request, subStream as string)).some(
        (consumer) => consumer.id === activeConsumer?.id,
      ),
    )
    .toBe(false);

  await tile.getByRole('button', { name: 'Start' }).first().click();
  await expect(tile).toHaveAttribute('data-state', 'playing', { timeout: 30_000 });

  // Layout switching keeps focus and toggles slot visibility cleanly.
  await page.getByRole('button', { name: '1×1' }).click();
  await expect(tile).toBeVisible();
  if (online[1]) {
    await expect(page.locator(`[data-channel-id="${online[1].id}"]`)).toHaveCount(0);
  }
  await page.getByRole('button', { name: '2×2' }).click();
  if (online[1]) {
    await expect(page.locator(`[data-channel-id="${online[1].id}"]`)).toBeVisible();
  }

  // The password is only ever submitted in the login body.
  expect(requestUrls.length).toBeGreaterThan(0);
  for (const requestUrl of requestUrls) {
    expect(requestUrl).not.toContain(password as string);
    expect(requestUrl).not.toContain(encodeURIComponent(password as string));
  }

  // No browser plugin, CSP, transport, or uncaught runtime errors. The only
  // tolerated message is the browser's own WebRTC ICE warning after the
  // deliberate fallback probe.
  const unexpectedConsoleErrors = consoleErrors.filter(
    (message) => !EXPECTED_CONSOLE_NOISE.some((pattern) => pattern.test(message)),
  );
  expect(unexpectedConsoleErrors).toEqual([]);
});

test('falls back to MSE and then HLS when WebRTC is blocked', async ({
  page,
  request,
  browserName,
}) => {
  requireLiveOrSkip(!credentialsMissing, 'NVR_USER and NVR_PASS are required for the live test');
  test.skip(browserName !== 'chromium', 'Fallback transports are verified on Chromium');

  const go2rtcReady = await go2rtcReachable(request);
  requireLiveOrSkip(go2rtcReady, `go2rtc is not reachable at ${go2rtcUrl}`);

  await page.route(
    (url) => url.pathname === '/api/webrtc',
    (route) => route.abort('connectionrefused'),
  );

  await page.goto('/');
  test.skip(
    !(await browserSupportsVideoTransport(page)),
    'this browser runtime lacks WebRTC, H.264 MediaSource, and native HLS support',
  );

  const channels = await page.evaluate(async () => {
    const response = await fetch('/api/channels');
    return response.json() as Promise<Array<{ id: number; online: boolean }>>;
  });
  const online = channels.filter((channel) => channel.online);
  requireLiveOrSkip(online.length > 0, 'the reference live test needs an online channel');

  const first = online[0]!;
  const tile = page.locator(`[data-channel-id="${first.id}"]`);

  await expect(tile).toHaveAttribute('data-transport', 'mse', { timeout: 30_000 });
  await expect(tile).toHaveAttribute('data-state', 'playing', { timeout: 30_000 });
  await expect
    .poll(() => currentTime(page, first.id), {
      message: 'MSE should advance the video clock',
      timeout: 30_000,
    })
    .toBeGreaterThan(0);
  expect(
    await page.evaluate(() => localStorage.getItem('hikvision-dashboard:live-transport')),
  ).toBe('mse');

  // Block MSE too. The stored preference still tries MSE first, then HLS.
  await page.route(
    (url) => url.pathname === '/api/stream.mp4',
    (route) => route.abort('connectionrefused'),
  );
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Live', exact: true })).toBeVisible();

  const hlsTile = page.locator(`[data-channel-id="${first.id}"]`);
  await expect(hlsTile).toHaveAttribute('data-transport', 'hls', { timeout: 30_000 });
  await expect(hlsTile).toHaveAttribute('data-state', 'playing', { timeout: 30_000 });
  await expect
    .poll(() => currentTime(page, first.id), {
      message: 'HLS should advance the video clock',
      timeout: 30_000,
    })
    .toBeGreaterThan(0);
  expect(
    await page.evaluate(() => localStorage.getItem('hikvision-dashboard:live-transport')),
  ).toBe('hls');
});
