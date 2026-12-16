import { expect, test, type Page, type Route } from '@playwright/test';
import { healthDocument } from './fixtures/health';

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const WEB_HOST = new URL(WEB_URL).hostname;

const HEALTH_DOC = healthDocument({
  checkedAt: '2026-11-26T18:00:00.000Z',
  skewSeconds: -1784300000,
});

const CHANNELS_DOC = [
  {
    id: 1,
    name: 'Front Door',
    online: true,
    streams: { main: 'ch1_main', sub: 'ch1_sub' },
    snapshotUrl: '/api/channels/1/snapshot',
  },
  {
    id: 2,
    name: 'Back Door',
    online: true,
    streams: { main: 'ch2_main', sub: 'ch2_sub' },
    snapshotUrl: '/api/channels/2/snapshot',
  },
  {
    id: 3,
    name: 'Camera 3',
    online: false,
    streams: { main: null, sub: null },
    snapshotUrl: '/api/channels/3/snapshot',
  },
  {
    id: 4,
    name: 'Camera 4',
    online: false,
    streams: { main: null, sub: null },
    snapshotUrl: '/api/channels/4/snapshot',
  },
];

const STREAMS_DOC = {
  publicBase: WEB_URL,
  whepPath: '/media/webrtc',
  msePath: '/media/stream.mp4',
};

async function installMockBrowserEnvironment(page: Page) {
  await page.clock.install();

  await page.addInitScript(() => {
    // Allow tests to toggle visibilityState deterministically without losing focus.
    let hidden = false;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    });
    (window as unknown as { __setHidden: (next: boolean) => void }).__setHidden = (
      next: boolean,
    ) => {
      hidden = next;
      document.dispatchEvent(new Event('visibilitychange'));
    };

    class MockRTCPeerConnection extends EventTarget {
      iceGatheringState: RTCIceGatheringState = 'complete';
      connectionState: RTCPeerConnectionState = 'new';
      localDescription: RTCSessionDescription | null = null;
      ontrack: ((event: RTCTrackEvent) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;

      addTransceiver() {
        return {} as RTCRtpTransceiver;
      }

      async createOffer() {
        return { type: 'offer' as const, sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n' };
      }

      async setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc as RTCSessionDescription;
      }

      async setRemoteDescription() {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 36;
        const ctx = canvas.getContext('2d');
        ctx?.fillRect(0, 0, 64, 36);
        const stream = canvas.captureStream(10);
        const track = stream.getVideoTracks()[0];
        if (track && this.ontrack) {
          this.ontrack({ track, streams: [stream] } as unknown as RTCTrackEvent);
        }
        this.connectionState = 'connected';
        this.onconnectionstatechange?.();
        this.dispatchEvent(new Event('connectionstatechange'));
      }

      close() {
        this.connectionState = 'closed';
      }
    }

    (window as unknown as { RTCPeerConnection: typeof RTCPeerConnection }).RTCPeerConnection =
      MockRTCPeerConnection as unknown as typeof RTCPeerConnection;
  });

  await page.context().addCookies([
    {
      name: 'sid',
      value: 'mock-session-id',
      domain: WEB_HOST,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);

  await page.route('**/api/session', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        user: { name: 'admin' },
        csrfToken: 'mock-csrf',
        expiresAt: '2026-11-27T18:00:00.000Z',
      }),
    }),
  );
  await page.route('**/api/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(HEALTH_DOC),
    }),
  );
  await page.route('**/api/system/throughput', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        networkRxBytesPerSecond: 12_500_000,
        sampledAt: new Date().toISOString(),
      }),
    }),
  );
  await page.route('**/api/channels', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(CHANNELS_DOC),
    }),
  );
  await page.route('**/api/streams', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(STREAMS_DOC),
    }),
  );
}

/** Layout buttons render before hydration; retry until the press lands. */
async function clickLayoutButton(page: Page, name: string) {
  const button = page.getByRole('button', { name });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await button.click();
    if ((await button.getAttribute('aria-pressed')) === 'true') break;
    await page.waitForTimeout(100);
  }
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

test.describe('Live UI behaviors (mocked media)', () => {
  // Everything here is mocked, including the session. Start from an empty
  // cookie jar so the suite never depends on (or spends) a device login.
  test.use({ storageState: { cookies: [], origins: [] } });

  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Mocked player checks run on Chromium',
  );

  test('shows only channels that can play video', async ({ page }) => {
    await installMockBrowserEnvironment(page);
    await page.route('**/api/channels', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 1,
            name: 'Camera 1',
            online: true,
            streams: { main: null, sub: null },
            snapshotUrl: '/api/channels/1/snapshot',
          },
        ]),
      }),
    );

    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'No live channels' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open channels' })).toBeVisible();
    await expect(page.locator('.video-tile')).toHaveCount(0);
  });

  test('sends a live heartbeat only while visible on the live page', async ({ page }) => {
    await installMockBrowserEnvironment(page);
    let clientEventPosts = 0;
    let heartbeats = 0;
    await page.route('**/api/client-events', async (route) => {
      clientEventPosts += 1;
      const body = route.request().postDataJSON() as { events?: { type?: string }[] };
      heartbeats += (body.events ?? []).filter((event) => event.type === 'heartbeat').length;
      await route.fulfill({ status: 204 });
    });
    await page.route('**/api/events**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          polledAt: '2026-11-26T18:00:00.000Z',
          pollIntervalSeconds: 15,
          latencySeconds: 15,
          realtime: false,
          window: null,
          items: [],
          failedChannels: [],
        }),
      }),
    );
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ warnings: [], incomplete: false, unavailable: [] }),
      }),
    );

    // Another path flushes client events but never sends a heartbeat.
    await page.goto('/events');
    await page.clock.runFor(61_000);
    await expect.poll(() => clientEventPosts).toBeGreaterThan(0);
    expect(heartbeats).toBe(0);

    await page.goto('/');
    await page.clock.runFor(30_500);
    await expect.poll(() => heartbeats).toBeGreaterThan(0);

    await page.evaluate(() =>
      (window as unknown as { __setHidden: (next: boolean) => void }).__setHidden(true),
    );
    const hiddenBaseline = heartbeats;
    await page.clock.runFor(61_000);
    await page.waitForTimeout(200);
    expect(heartbeats).toBe(hiddenBaseline);

    await page.evaluate(() =>
      (window as unknown as { __setHidden: (next: boolean) => void }).__setHidden(false),
    );
    await page.clock.runFor(30_500);
    await expect.poll(() => heartbeats).toBeGreaterThan(hiddenBaseline);
  });

  test('supports grid layouts, stop/start, idle teardown/resume, and snapshot error toast', async ({
    page,
  }) => {
    await installMockBrowserEnvironment(page);

    await page.route('**/media/webrtc*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/sdp',
        body: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n',
      }),
    );
    await page.route('**/api/channels/1/snapshot*', (route) =>
      route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'snapshot_unavailable' }),
      }),
    );

    await page.goto('/');

    const tile1 = page.locator('[data-channel-id="1"]');
    const tile2 = page.locator('[data-channel-id="2"]');
    const tile3 = page.locator('[data-channel-id="3"]');
    const tile4 = page.locator('[data-channel-id="4"]');

    await expect(tile1).toHaveAttribute('data-state', 'playing');
    await expect(tile2).toHaveAttribute('data-state', 'playing');
    // Offline channels stay on Channels and System, not on Live.
    await expect(tile3).toHaveCount(0);
    await expect(tile4).toHaveCount(0);

    // The health strip reports storage state and channels. Device identity is
    // deliberately not asserted against a specific real device.
    const strip = page.locator('.health-strip');
    await expect(strip).toContainText('GB used');
    await expect(strip).toContainText('2 / 4 online');
    await expect(strip).not.toContainText('Clock');
    await expect(strip).not.toContainText('Compared with the server');
    await expect(strip).not.toContainText('placeholder');
    await expect(strip.locator('.health-warning')).toHaveCount(1);

    // Grid layout switching: 1x1 renders only the focused tile; 2x2 restores all 4.
    await clickLayoutButton(page, '1×1');
    await expect(tile1).toBeVisible();
    await expect(tile2).toHaveCount(0);
    await clickLayoutButton(page, '3×3');
    await expect(page.locator('.grid-empty')).toHaveCount(7);
    await clickLayoutButton(page, '2×2');
    await expect(tile2).toBeVisible();

    // Snapshot failure shows an error toast without breaking the playing tile.
    // (A stream-closing toast from the layout switches may also be up, so
    // match the error text itself rather than any status region.)
    await tile1.getByRole('button', { name: 'Snapshot' }).click();
    await expect(page.getByText('Snapshot failed with HTTP 502')).toBeVisible();
    await expect(tile1).toHaveAttribute('data-state', 'playing');

    // Stop releases the tile and confirms the close in the toast; Start
    // re-attaches it.
    await tile1.getByRole('button', { name: 'Stop' }).click();
    await expect(tile1).toHaveAttribute('data-state', 'stopped');
    await expect(page.getByText('Stream closed.')).toBeVisible();
    await tile1.getByRole('button', { name: 'Start' }).first().click();
    await expect(tile1).toHaveAttribute('data-state', 'playing');

    // Hiding the tab for 30 s tears down active tiles; returning resumes them.
    await page.evaluate(() =>
      (window as unknown as { __setHidden: (next: boolean) => void }).__setHidden(true),
    );
    await page.clock.runFor(29_500);
    await expect(tile1).toHaveAttribute('data-state', 'playing');
    await page.clock.runFor(1_000);
    await expect(tile1).toHaveAttribute('data-state', 'paused');
    await expect(tile2).toHaveAttribute('data-state', 'paused');

    await page.evaluate(() =>
      (window as unknown as { __setHidden: (next: boolean) => void }).__setHidden(false),
    );
    await expect(tile1).toHaveAttribute('data-state', 'playing');
    await expect(tile2).toHaveAttribute('data-state', 'playing');
  });

  test('reconnects a frozen tile instead of showing Live on a still frame', async ({ page }) => {
    await installMockBrowserEnvironment(page);
    await page.route('**/media/webrtc*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/sdp',
        body: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n',
      }),
    );

    await page.goto('/');
    const tile1 = page.locator('[data-channel-id="1"]');
    await expect(tile1).toHaveAttribute('data-state', 'playing');

    // A rebooted NVR leaves the transport "connected" while frames stop.
    await page.evaluate(() => {
      const video = document.querySelector('[data-channel-id="1"] video') as HTMLVideoElement;
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 5 });
      Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
    });

    await page.clock.runFor(12_500);
    await expect(tile1).toHaveAttribute('data-state', 'connecting');
    await expect(tile1).toContainText('Reconnecting in 1 s');
  });

  test('reattaches an exhausted tile when the device reports recovery', async ({ page }) => {
    await installMockBrowserEnvironment(page);
    let degraded = true;

    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(healthDocument({ degraded })),
      }),
    );
    const media = (route: Route) =>
      degraded
        ? route.fulfill({ status: 503, body: 'unavailable' })
        : route.fulfill({
            status: 200,
            contentType: 'application/sdp',
            body: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n',
          });
    await page.route('**/media/webrtc*', media);

    await page.goto('/');
    const tile1 = page.locator('[data-channel-id="1"]');

    // Each clock jump fires one backoff step; the 503 round-trips need real
    // time, so wait for the tile to reach its exhausted state.
    for (let step = 0; step < 8; step += 1) {
      if ((await tile1.getAttribute('data-state')) === 'error') break;
      await page.clock.runFor(35_000);
      await page.waitForTimeout(150);
    }
    await expect(tile1).toHaveAttribute('data-state', 'error');

    // The first healthy poll after a degraded one reattaches without a click.
    degraded = false;
    await page.clock.runFor(30_000);
    await expect(tile1).toHaveAttribute('data-state', 'playing');
  });

  test('backs off 1/2/4/8/16/30 s for 6 attempts and recovers on manual Retry', async ({
    page,
  }) => {
    await installMockBrowserEnvironment(page);

    let failMedia = true;
    await page.route('**/media/webrtc*', (route) => {
      if (failMedia) {
        return route.fulfill({ status: 503, body: 'unavailable' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/sdp',
        body: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n',
      });
    });

    await page.goto('/');

    const tile1 = page.locator('[data-channel-id="1"]');
    await expect(tile1).toContainText('Reconnecting in 1 s');
    await page.clock.runFor(1_100);
    await expect(tile1).toContainText('Reconnecting in 2 s');
    await page.clock.runFor(2_100);
    await expect(tile1).toContainText('Reconnecting in 4 s');
    await page.clock.runFor(4_100);
    await expect(tile1).toContainText('Reconnecting in 8 s');
    await page.clock.runFor(8_100);
    await expect(tile1).toContainText('Reconnecting in 16 s');
    await page.clock.runFor(16_100);
    await expect(tile1).toContainText('Reconnecting in 30 s');
    await page.clock.runFor(30_100);

    await expect(tile1).toHaveAttribute('data-state', 'error');
    await expect(tile1.getByRole('button', { name: 'Retry' }).first()).toBeVisible();

    failMedia = false;
    await tile1.getByRole('button', { name: 'Retry' }).first().click();
    await expect(tile1).toHaveAttribute('data-state', 'playing');
  });
});
