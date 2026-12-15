import { expect, test, type Page } from '@playwright/test';
import { healthDocument } from './fixtures/health';

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const WEB_HOST = new URL(WEB_URL).hostname;

const HEALTH_DOC = healthDocument({
  checkedAt: '2026-11-30T18:00:00.000Z',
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
];

const STREAMS_DOC = {
  publicBase: WEB_URL,
  whepPath: '/media/webrtc',
  msePath: '/media/stream.mp4',
};

const SEGMENT = {
  channel: 1,
  trackId: 101,
  start: '1970-05-11T23:44:22Z',
  end: '1970-05-12T00:22:21Z',
  codec: 'H.264-BP',
  playbackUri:
    'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700511T234422Z&endtime=19700512T002221Z&name=00000000020000000&size=1019216112',
  name: '00000000020000000',
  size: 1019216112,
};

const SECOND_SEGMENT = {
  ...SEGMENT,
  start: '1970-05-11T22:00:00Z',
  end: '1970-05-11T22:30:00Z',
  playbackUri:
    'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700511T220000Z&endtime=19700511T223000Z&name=2&size=3',
};

const FOLLOWING_SEGMENT = {
  ...SEGMENT,
  start: '1970-05-11T22:30:00Z',
  end: '1970-05-11T23:00:00Z',
  playbackUri:
    'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700511T223000Z&endtime=19700511T230000Z&name=9&size=10',
};

const FORWARD_SEGMENT = {
  ...SEGMENT,
  start: '1970-05-11T22:00:10Z',
  end: '1970-05-11T23:00:00Z',
  playbackUri:
    'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700511T220010Z&endtime=19700511T230000Z&name=5&size=6',
};

const SHORT_SEGMENT = {
  ...SEGMENT,
  start: '1970-05-11T22:00:00Z',
  end: '1970-05-11T22:00:10Z',
  playbackUri:
    'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700511T220000Z&endtime=19700511T220010Z&name=7&size=8',
};

const NEIGHBOUR_SEGMENT = {
  ...SEGMENT,
  start: '1970-05-13T01:00:00Z',
  end: '1970-05-13T01:10:00Z',
  playbackUri:
    'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700513T010000Z&endtime=19700513T011000Z&name=3&size=4',
};

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
  Buffer.alloc(200, 0),
  Buffer.from([0xff, 0xd9]),
]);

const MP4 = Buffer.from('mock-mp4-export');

/** Horizontal position of a time in the un-zoomed day, as a 0–1 ratio. */
const DAY_START_MS = Date.parse('1970-05-11T00:00:00Z');
function dayRatio(iso: string): number {
  return (Date.parse(iso) - DAY_START_MS) / 86_400_000;
}

/** Wait for the drag label to show a time within two seconds of `iso`. */
async function expectDragClockNear(page: Page, iso: string) {
  const target = new Date(iso);
  const targetSeconds =
    target.getUTCHours() * 3600 + target.getUTCMinutes() * 60 + target.getUTCSeconds();
  await expect
    .poll(async () => {
      const text = (await page.locator('.timeline-drag-time').textContent()) ?? '';
      const match = /^(\d{2}):(\d{2}):(\d{2})$/.exec(text);
      if (!match) return Number.POSITIVE_INFINITY;
      const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      return Math.abs(seconds - targetSeconds);
    })
    .toBeLessThanOrEqual(2);
}

/**
 * Wait for the device-clock day to be selected before choosing another day.
 * The health query can resolve after the calendar and briefly re-select the
 * device day, which would swap the segment list underneath the test.
 */
async function waitForDeviceDay(page: Page) {
  await expect(page.getByRole('gridcell', { name: /12.*has recordings/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
}

/** Click the timeline at a wall-clock time; the track owns the pointer events. */
async function clickTimeline(page: Page, iso: string) {
  const track = page.locator('.timeline-track');
  await track.scrollIntoViewIfNeeded();
  const box = await track.boundingBox();
  if (!box) throw new Error('timeline is not visible');
  await track.click({ position: { x: box.width * dayRatio(iso), y: box.height / 2 } });
}

/** Replace the video element's buffered ranges with a fixed stub. */
async function stubBuffered(page: Page, ranges: Array<[number, number]>) {
  await page.evaluate((stubRanges) => {
    const video = document.querySelector('.playback-video') as HTMLVideoElement | null;
    if (!video) throw new Error('playback video is not on the page');
    Object.defineProperty(video, 'buffered', {
      configurable: true,
      value: {
        length: stubRanges.length,
        start: (index: number) => stubRanges[index]![0],
        end: (index: number) => stubRanges[index]![1],
      },
    });
    // The mocked source is a canvas stream; give the element a writable
    // playhead and a settled state so the local-seek path can run on it.
    let playhead = video.currentTime;
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => playhead,
      set: (value: number) => {
        playhead = value;
      },
    });
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(video, 'seeking', { configurable: true, get: () => false });
    Object.defineProperty(video, 'ended', { configurable: true, get: () => false });
  }, ranges);
}

/** Open the newest segment on the device day, then pause near its start. */
async function openPausedAtSegmentStart(page: Page) {
  await page.goto('/playback');
  await waitForDeviceDay(page);
  await page.locator('.transport-play').click();
  await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
  await page.locator('.transport-play').click();
  await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Play');
}

async function installMockEnvironment(
  page: Page,
  items: Array<Record<string, unknown>> = [SEGMENT, SECOND_SEGMENT, NEIGHBOUR_SEGMENT],
  options: {
    thumbnailMiss?: boolean;
    playbackDeleteGate?: () => Promise<void>;
    playbackPostGate?: () => Promise<void>;
    /** Whether the n-th (1-based) registration POST carries a mediaPath. */
    mediaPathOnPost?: (postIndex: number) => boolean;
    webrtcGate?: () => Promise<void>;
    mediaFailure?: boolean;
    mediaGate?: () => Promise<void>;
    /** Echo the requested start/end back so the session matches the segment. */
    echoSession?: boolean;
  } = {},
) {
  const playbackRequests: string[] = [];
  const playbackStops: string[] = [];
  const exportRequests: string[] = [];
  const clientEvents: Array<{
    type: string;
    data?: Record<string, string | number | boolean>;
  }> = [];
  // Interleaved stop/export markers so a test can assert their order.
  const downloadEvents: string[] = [];
  let mediaAttempts = 0;
  const mediaPaths: string[] = [];
  let exportPolls = 0;

  await page.addInitScript(() => {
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
        const context = canvas.getContext('2d');
        context?.fillRect(0, 0, 64, 36);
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
        expiresAt: '2026-12-01T18:00:00.000Z',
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
  await page.route('**/api/recordings/days*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ days: [11, 12], recordType: 'time' }),
    }),
  );
  await page.route(/\/api\/recordings\?/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items,
        window: { start: '1970-05-10T00:00:00Z', end: '1970-05-13T23:59:59Z' },
        cursor: null,
      }),
    }),
  );
  await page.route(/\/api\/playback\/segments\?/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ intervalSeconds: 10, active: null, segments: [] }),
    }),
  );
  await page.route('**/api/playback', async (route) => {
    if (route.request().method() === 'POST') {
      playbackRequests.push(route.request().postData() ?? '');
      await options.playbackPostGate?.();
      const includeMediaPath = options.mediaPathOnPost
        ? options.mediaPathOnPost(playbackRequests.length)
        : Boolean(options.mediaFailure || options.mediaGate || options.playbackPostGate);
      const stream = `pb_1_${playbackRequests.length}`;
      const requested =
        options.echoSession === true
          ? (JSON.parse(route.request().postData() ?? '{}') as { start?: string; end?: string })
          : null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          stream,
          channel: 1,
          start: requested?.start ?? SEGMENT.start,
          end: requested?.end ?? SEGMENT.end,
          createdAt: '2026-11-30T18:00:00.000Z',
          ...(includeMediaPath ? { mediaPath: `/media/${stream}.mp4` } : {}),
        }),
      });
    }
    return route.fulfill({ status: 204, body: '' });
  });
  await page.route(/\/api\/playback\/pb_/, async (route) => {
    playbackStops.push(route.request().url());
    downloadEvents.push('stop');
    await options.playbackDeleteGate?.();
    return route.fulfill({ status: 204, body: '' });
  });
  await page.route('**/media/webrtc*', async (route) => {
    await options.webrtcGate?.();
    return route.fulfill({
      status: 200,
      contentType: 'application/sdp',
      body: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n',
    });
  });
  await page.route(/\/media\/pb_[^/]+\.mp4/, async (route) => {
    mediaAttempts += 1;
    mediaPaths.push(new URL(route.request().url()).pathname);
    await options.mediaGate?.();
    return route.fulfill({ status: 500, body: '' });
  });
  await page.route('**/api/recordings/snapshot*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/jpeg',
      body: JPEG,
    }),
  );
  await page.route(/\/api\/recordings\/thumbnail\?/, (route) => {
    if (options.thumbnailMiss) {
      return route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'thumbnail_unavailable' }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'image/jpeg',
      headers: { 'x-thumbnail-time': '1970-05-11T22:15:00Z' },
      body: JPEG,
    });
  });
  await page.route('**/api/exports', (route) => {
    if (route.request().method() !== 'POST') {
      return route.fulfill({ status: 405, body: '' });
    }
    exportRequests.push(route.request().postData() ?? '');
    downloadEvents.push('export');
    return route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({
        id: '11111111-1111-4111-8111-111111111111',
        channel: 1,
        start: SEGMENT.start,
        end: SEGMENT.end,
        format: 'mp4',
        status: 'running',
        progress: 10,
        bytes: null,
        error: null,
        createdAt: '2026-11-30T18:00:00.000Z',
        startedAt: '2026-11-30T18:00:01.000Z',
        finishedAt: null,
      }),
    });
  });
  await page.route(/\/api\/exports\/[0-9a-f-]+$/, (route) => {
    exportPolls += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: '11111111-1111-4111-8111-111111111111',
        channel: 1,
        start: SEGMENT.start,
        end: SEGMENT.end,
        format: 'mp4',
        status: exportPolls >= 2 ? 'succeeded' : 'running',
        progress: exportPolls >= 2 ? 100 : 50,
        bytes: exportPolls >= 2 ? MP4.length : null,
        error: null,
        createdAt: '2026-11-30T18:00:00.000Z',
        startedAt: '2026-11-30T18:00:01.000Z',
        finishedAt: exportPolls >= 2 ? '2026-11-30T18:00:05.000Z' : null,
      }),
    });
  });
  await page.route('**/api/exports/11111111-1111-4111-8111-111111111111/download', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'video/mp4',
      headers: { 'content-disposition': 'attachment; filename="channel1_19700511234422.mp4"' },
      body: MP4,
    }),
  );
  await page.route('**/api/client-events', (route) => {
    const body = route.request().postDataJSON() as {
      events?: Array<{ type: string; data?: Record<string, string | number | boolean> }>;
    };
    const events = Array.isArray(body.events) ? body.events : [];
    clientEvents.push(...events);
    return route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ accepted: events.length }),
    });
  });

  return {
    playbackRequests,
    playbackStops,
    exportRequests,
    downloadEvents,
    clientEvents,
    mediaAttempts: () => mediaAttempts,
    mediaPaths,
  };
}

test.describe('Playback UI (mocked device)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Mocked playback checks run on Chromium',
  );

  test('browses recorded days, controls playback, snapshots, and exports', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);

    await page.goto('/playback');

    await expect(page.getByRole('heading', { name: 'Playback', exact: true })).toBeVisible();
    await expect(page.locator('footer').getByText('12.5 MB/s')).toBeVisible();
    await expect(page.locator('.freshness').first()).toContainText('Updated');
    const calendarTitle = page.locator('.calendar-month');
    await expect(calendarTitle).toHaveText('May 1970');

    // The device's current day is selected on load and its newest segment is
    // highlighted, but the device is left free for previews until Play.
    const currentDay = page.getByRole('gridcell', { name: /12.*has recordings/ });
    await expect(currentDay).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.recording-item')).toHaveCount(1);
    await expect(page.locator('.recording-item').first()).toContainText('23:44:22');
    await expect.poll(() => playbackRequests.length).toBe(0);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Play');
    await expect(page.locator('.playback-overlay')).toContainText('Ready to play');

    await page.locator('.transport-play').click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    expect(JSON.parse(playbackRequests[0] ?? '{}')).toMatchObject({
      start: SEGMENT.start,
      segmentStart: SEGMENT.start,
    });
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');

    await page.getByRole('button', { name: 'Next month' }).click();
    await expect(calendarTitle).toHaveText('June 1970');
    await page.getByRole('button', { name: 'Previous month' }).click();
    await expect(calendarTitle).toHaveText('May 1970');

    const day = page.getByRole('gridcell', { name: /11.*has recordings/ });
    await expect(day).toBeEnabled();
    await day.click();

    const segments = page.locator('.recording-item');
    // The device search widens by a day; the neighbouring-day segment is not
    // part of this day's list.
    await expect(segments).toHaveCount(2);
    // Newest first: 23:44 comes before 22:00.
    await expect(segments.first()).toContainText('23:44:22');
    await expect(segments.first()).toContainText('CH 1');
    await expect(segments.nth(1)).toContainText('22:00:00');
    await expect(page.getByRole('heading', { name: 'Multi-channel playback' })).toHaveCount(0);
    // Choosing a day selects its newest segment without opening the device.
    await expect.poll(() => playbackRequests.length).toBe(1);

    // The timeline opens zoomed around the autoplaying segment; Reset restores
    // the full day so both recordings are visible.
    await expect(page.locator('.timeline-segment')).toHaveCount(1);
    await page.getByRole('button', { name: 'Reset' }).click();
    await expect(page.locator('.timeline-segment')).toHaveCount(2);

    // Bars are proportional to their duration, not forced to a large minimum.
    const trackBox = await page.locator('.timeline-track').boundingBox();
    const barBox = await page.locator('.timeline-segment').first().boundingBox();
    if (!trackBox || !barBox) throw new Error('timeline is not visible');
    expect(barBox.width).toBeLessThan(trackBox.width * 0.1);

    // Pressing Play opens the selected segment; pause and resume reuse it.
    await page.locator('.transport-play').click();
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
    await page.locator('.transport-play').click();
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Play');
    await page.locator('.transport-play').click();
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
    await expect.poll(() => playbackRequests.length).toBe(2);

    // A drag can start on one bar and end inside another segment; it must
    // seek to the segment under the pointer rather than clamp to the selected
    // one.
    const bars = page.locator('.timeline-segment');
    await page.locator('.timeline-track').scrollIntoViewIfNeeded();
    const firstBar = await bars.nth(0).boundingBox();
    const secondBar = await bars.nth(1).boundingBox();
    if (!firstBar || !secondBar) throw new Error('timeline bars are not visible');
    await page.mouse.move(firstBar.x + firstBar.width / 2, firstBar.y + firstBar.height / 2);
    await page.mouse.down();
    await page.mouse.move(secondBar.x + secondBar.width / 2, secondBar.y + secondBar.height / 2, {
      steps: 8,
    });
    await page.mouse.up();
    await expect.poll(() => playbackRequests.length).toBe(3);
    expect(JSON.parse(playbackRequests[2] ?? '{}')).toMatchObject({
      playbackUri: SECOND_SEGMENT.playbackUri,
    });

    // Clicking a timeline position restarts the source at that time inside the
    // segment, not at the segment's first frame. The view may still be zoomed
    // around the played segment, so return to the full day first: a day-ratio
    // click in a zoomed view would clamp to the window edge.
    const resetView = page.getByRole('button', { name: 'Reset' });
    if (await resetView.isEnabled()) {
      await resetView.click();
      await expect(resetView).toBeDisabled();
    }
    await clickTimeline(page, '1970-05-11T22:15:00Z');
    await expect.poll(() => playbackRequests.length).toBe(4);
    const clicked = JSON.parse(playbackRequests[3] ?? '{}');
    expect(clicked.segmentStart).toBe(SECOND_SEGMENT.start);
    expect(Date.parse(clicked.start)).toBeGreaterThan(Date.parse(SECOND_SEGMENT.start));
    expect(Date.parse(clicked.start)).toBeLessThan(Date.parse(SECOND_SEGMENT.end));

    // Segment skipping restarts the short-lived source at the neighbouring
    // segment's start, not one frame later.
    await page.getByRole('button', { name: 'Next segment' }).click();
    await expect.poll(() => playbackRequests.length).toBe(5);
    expect(JSON.parse(playbackRequests[4] ?? '{}').segmentStart).toBe(SEGMENT.start);

    // The timeline slider responds to arrow keys. The next playback request is
    // the stable signal: the rendered clock can lag the seek.
    const beforeKey = JSON.parse(playbackRequests[4] ?? '{}');
    await page.locator('.timeline-track').focus();
    await page.locator('.timeline-track').press('ArrowRight');
    await expect.poll(() => playbackRequests.length).toBe(6);
    const afterKey = JSON.parse(playbackRequests[5] ?? '{}');
    expect(Date.parse(afterKey.start) - Date.parse(beforeKey.start)).toBe(10_000);
    expect(afterKey.segmentStart).toBe(SEGMENT.start);
    await expect(page.locator('.transport-clock')).toHaveText(afterKey.start.slice(11, 19));

    // Previous/Next cross to the neighbouring segment's start. (The player's
    // timeupdate may clamp the clock back to the segment start, so mid-segment
    // behaviour is covered by the controller unit path rather than this timing.)
    await page.getByRole('button', { name: 'Previous segment' }).click();
    await expect.poll(() => playbackRequests.length).toBe(7);
    expect(JSON.parse(playbackRequests[6] ?? '{}').segmentStart).toBe(SECOND_SEGMENT.start);
    expect(Date.parse(JSON.parse(playbackRequests[6] ?? '{}').start)).toBe(
      Date.parse(SECOND_SEGMENT.start),
    );
    await page.getByRole('button', { name: 'Next segment' }).click();
    await expect.poll(() => playbackRequests.length).toBe(8);
    expect(JSON.parse(playbackRequests[7] ?? '{}').segmentStart).toBe(SEGMENT.start);

    // Speed selection is forwarded to the media element, including the two
    // fastest steps. The mocked source is a canvas MediaStream, where Chromium
    // ignores playbackRate, so record what the player assigns to the element.
    await page.evaluate(() => {
      const rates = new WeakMap<HTMLMediaElement, number>();
      Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', {
        configurable: true,
        get() {
          return rates.get(this) ?? 1;
        },
        set(value: number) {
          rates.set(this, value);
        },
      });
    });
    await page.getByLabel('Playback speed').selectOption('2');
    await expect(page.getByLabel('Playback speed')).toHaveValue('2');
    for (const speed of ['2', '8', '16']) {
      await page.getByLabel('Playback speed').selectOption(speed);
      await expect(page.getByLabel('Playback speed')).toHaveValue(speed);
      await expect
        .poll(() =>
          page
            .locator('video.playback-video')
            .evaluate((video: HTMLVideoElement) => video.playbackRate),
        )
        .toBe(Number(speed));
    }

    // Wheel zoom changes the window and enables Zoom out; a drag seeks to the
    // recording under the pointer. Anchor the zoom near the evening segments so
    // they stay in view, then drag onto the first bar.
    const track = page.locator('.timeline-track');
    const preZoomBox = await track.boundingBox();
    if (!preZoomBox) throw new Error('timeline is not visible');
    await track.hover({ position: { x: preZoomBox.width * 0.9, y: 60 } });
    await page.mouse.wheel(0, -120);
    await expect(page.getByRole('button', { name: 'Zoom out' })).toBeEnabled();
    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    const zoomedBar = await page.locator('.timeline-segment').first().boundingBox();
    if (!box || !zoomedBar) throw new Error('timeline is not visible');
    // Drag along the bottom strip: below the segment bars (bottom: 12px) and
    // inside the viewport so the pointer is not clamped.
    const dragY = box.y + box.height - 6;
    await page.mouse.move(box.x + box.width * 0.1, dragY);
    await page.mouse.down();
    await page.mouse.move(zoomedBar.x + zoomedBar.width / 2, dragY, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => playbackRequests.length).toBe(9);

    // Snapshot downloads a JPEG through the proxied route.
    const snapshotDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Snapshot current frame' }).click();
    const snapshot = await snapshotDownload;
    expect(snapshot.suggestedFilename()).toMatch(/^channel1_.*\.jpg$/);

    // Per-segment download creates the whole-segment export and downloads it
    // automatically when the queue reports success.
    const exportDownload = page.waitForEvent('download', { timeout: 15_000 });
    await page
      .getByRole('button', { name: /Download segment CH 1/ })
      .first()
      .click();
    await expect(page.locator('.export-status')).toHaveText('succeeded', { timeout: 15_000 });
    const video = await exportDownload;
    expect(video.suggestedFilename()).toMatch(/\.mp4$/);
  });

  test('keeps the selected day when switching channels', async ({ page }) => {
    await installMockEnvironment(page);

    await page.goto('/playback');
    await waitForDeviceDay(page);
    const day = page.getByRole('gridcell', { name: /11.*has recordings/ });
    await day.click();
    await expect(day).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.recording-item')).toHaveCount(2);

    const channel = page.locator('select[aria-label="Playback channel"]').first();
    await channel.selectOption('2');
    await expect(channel).toHaveValue('2');
    // The same day stays selected and its segment list stays on screen.
    await expect(day).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.recording-item')).toHaveCount(2);
  });

  test('keeps an established player running during a segment download', async ({ page }) => {
    const { playbackStops, exportRequests, downloadEvents, clientEvents } =
      await installMockEnvironment(page);

    await page.goto('/playback');
    await waitForDeviceDay(page);
    // Clicking the segment row (rather than Play) emits the select click-path event.
    await page.locator('.recording-item').first().click();
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
    // First frame reached and the connecting overlay gone: the session is
    // established, so the download must not stop it.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector('.playback-video') as HTMLVideoElement | null;
          return video?.readyState ?? 0;
        }),
      )
      .toBeGreaterThanOrEqual(2);
    await expect(page.locator('.playback-overlay')).toHaveCount(0);
    await expect(page.locator('.transport-clock')).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
    const stopsBefore = playbackStops.length;
    const eventsBefore = downloadEvents.length;

    const exportDownload = page.waitForEvent('download', { timeout: 15_000 });
    await page
      .getByRole('button', { name: /Download segment CH 1/ })
      .first()
      .click();
    await expect(page.locator('.export-status')).toHaveText('succeeded', { timeout: 15_000 });
    const video = await exportDownload;
    expect(video.suggestedFilename()).toMatch(/\.mp4$/);

    expect(playbackStops).toHaveLength(stopsBefore);
    expect(exportRequests).toHaveLength(1);
    expect(downloadEvents.slice(eventsBefore)).toEqual(['export']);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
    await expect(page.locator('.transport-clock')).not.toHaveText('--:--:--');

    // Click-path events flush in batches; poll until the download event lands.
    await expect
      .poll(
        () => clientEvents.find((event) => event.type === 'playback.download')?.data?.keptPlaying,
      )
      .toBe(true);
    // The generic button-click event for the download control lands too.
    await expect
      .poll(() =>
        clientEvents.some(
          (event) =>
            event.type === 'ui.click' && String(event.data?.label ?? '').includes('Download'),
        ),
      )
      .toBe(true);
    const pageViewIndex = clientEvents.findIndex(
      (event) =>
        event.type === 'page.view' &&
        typeof event.data?.path === 'string' &&
        event.data.path.includes('/playback'),
    );
    const selectIndex = clientEvents.findIndex((event) => event.type === 'playback.select');
    expect(pageViewIndex).toBeGreaterThanOrEqual(0);
    expect(selectIndex).toBeGreaterThan(pageViewIndex);
    expect(clientEvents[selectIndex]?.data).toMatchObject({
      channel: SEGMENT.channel,
      startMs: Date.parse(SEGMENT.start),
    });

    // Unloading reports page.leave through the keepalive flush.
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await expect.poll(() => clientEvents.some((event) => event.type === 'page.leave')).toBe(true);
  });

  test('keeps a paused but open player during a segment download', async ({ page }) => {
    const { playbackStops, exportRequests, downloadEvents } = await installMockEnvironment(page);

    await openPausedAtSegmentStart(page);
    // Paused, but the first frame is ready and no open is in flight: the
    // session is established, so the download must not stop it.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector('.playback-video') as HTMLVideoElement | null;
          return video?.readyState ?? 0;
        }),
      )
      .toBeGreaterThanOrEqual(2);
    const stopsBefore = playbackStops.length;
    const eventsBefore = downloadEvents.length;

    const exportDownload = page.waitForEvent('download', { timeout: 15_000 });
    await page
      .getByRole('button', { name: /Download segment CH 1/ })
      .first()
      .click();
    await expect(page.locator('.export-status')).toHaveText('succeeded', { timeout: 15_000 });
    const video = await exportDownload;
    expect(video.suggestedFilename()).toMatch(/\.mp4$/);

    expect(playbackStops).toHaveLength(stopsBefore);
    expect(exportRequests).toHaveLength(1);
    expect(downloadEvents.slice(eventsBefore)).toEqual(['export']);
    // Still paused on the same frame afterwards.
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Play');
    await expect(page.locator('.transport-clock')).not.toHaveText('--:--:--');
  });

  test('stops a still-opening player before a segment download', async ({ page }) => {
    let releaseMedia: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseMedia = resolve;
    });
    const { playbackStops, exportRequests, downloadEvents, clientEvents } =
      await installMockEnvironment(page, undefined, {
        mediaGate: () => gate,
      });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.locator('.transport-play').click();

    // Opening, before the first frame: the gated media load holds the player
    // in its connecting state, which shows the cancel action.
    await expect(page.getByRole('button', { name: 'Cancel opening recording' })).toBeVisible();
    await expect(page.locator('.playback-overlay')).toContainText('Opening recording…');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector('.playback-video') as HTMLVideoElement | null;
          return video?.readyState ?? 0;
        }),
      )
      .toBeLessThan(2);
    const stopsBefore = playbackStops.length;
    const eventsBefore = downloadEvents.length;

    const exportDownload = page.waitForEvent('download', { timeout: 15_000 });
    await page
      .getByRole('button', { name: /Download segment CH 1/ })
      .first()
      .click();
    await expect(page.locator('.export-status')).toHaveText('succeeded', { timeout: 15_000 });
    const video = await exportDownload;
    expect(video.suggestedFilename()).toMatch(/\.mp4$/);

    // Stop-first is retained while opening: DELETE before the export POST,
    // with the playing state and position cleared.
    expect(downloadEvents.slice(eventsBefore)).toEqual(['stop', 'export']);
    expect(playbackStops).toHaveLength(stopsBefore + 1);
    expect(exportRequests).toHaveLength(1);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Play');
    await expect(page.locator('.transport-clock')).toHaveText('--:--:--');
    await expect
      .poll(
        () => clientEvents.find((event) => event.type === 'playback.download')?.data?.keptPlaying,
      )
      .toBe(false);
    releaseMedia();
  });

  test('cancels a start still registering before a segment download', async ({ page }) => {
    let releaseRegistration: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    const { playbackRequests, exportRequests, mediaAttempts, clientEvents } =
      await installMockEnvironment(page, undefined, {
        playbackPostGate: () => gate,
      });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.locator('.transport-play').click();
    // The registration POST is held in flight: no session exists yet, but
    // playback is busy — the window a download must stop first.
    await expect.poll(() => playbackRequests.length).toBe(1);

    const exportDownload = page.waitForEvent('download', { timeout: 15_000 });
    await page
      .getByRole('button', { name: /Download segment CH 1/ })
      .first()
      .click();
    await expect(page.locator('.export-status')).toHaveText('succeeded', { timeout: 15_000 });
    const video = await exportDownload;
    expect(video.suggestedFilename()).toMatch(/\.mp4$/);
    expect(exportRequests).toHaveLength(1);

    await expect
      .poll(
        () => clientEvents.find((event) => event.type === 'playback.download')?.data?.keptPlaying,
      )
      .toBe(false);

    // Releasing the held registration must not open the cancelled session:
    // the download's stop bumped the generation, so no media is fetched.
    releaseRegistration();
    await page.waitForTimeout(600);
    expect(mediaAttempts()).toBe(0);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Play');
    await expect(page.locator('.transport-clock')).toHaveText('--:--:--');
  });

  test('a superseded stop does not clear busy for a registering start before a download', async ({
    page,
  }) => {
    // Mutable gates stay open for the established first session, then close
    // one phase at a time: the WebRTC attempt (so Cancel shows), the Cancel
    // stop's DELETE, and finally the third registration POST.
    let releaseClose: () => void = () => undefined;
    let closeGate = Promise.resolve();
    let releaseWebrtc: () => void = () => undefined;
    let webrtcGate = Promise.resolve();
    let releaseRegistration: () => void = () => undefined;
    const registrationGate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    let postsSeen = 0;
    const { playbackRequests, playbackStops, exportRequests, mediaAttempts } =
      await installMockEnvironment(page, undefined, {
        playbackDeleteGate: () => closeGate,
        playbackPostGate: async () => {
          postsSeen += 1;
          if (postsSeen >= 3) await registrationGate;
        },
        // Only the third session is recorded-media (MSE), so a wrongly
        // completed start is observable as a media attempt.
        mediaPathOnPost: (postIndex) => postIndex >= 3,
        webrtcGate: () => webrtcGate,
      });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.locator('.transport-play').click();
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector('.playback-video') as HTMLVideoElement | null;
          return video?.readyState ?? 0;
        }),
      )
      .toBeGreaterThanOrEqual(2);

    // Reopening the row holds the player in its connecting state, where the
    // Cancel action is offered.
    webrtcGate = new Promise<void>((resolve) => {
      releaseWebrtc = resolve;
    });
    await page.locator('.recording-item').first().click();
    const cancel = page.getByRole('button', { name: 'Cancel opening recording' });
    await expect(cancel).toBeVisible();
    await expect.poll(() => playbackRequests.length).toBe(2);

    // Cancel stops the session with its DELETE held in flight.
    closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    await cancel.click();
    await expect.poll(() => playbackStops.length).toBe(2);
    await expect(page.locator('.playback-overlay')).toContainText('Ready to play');

    // A row click (no busy guard) begins a new start whose registration POST
    // is held, while the old stop is still in flight.
    await page.locator('.recording-item').first().click();
    await expect.poll(() => playbackRequests.length).toBe(3);

    // The old stop now lands: its finally must not clear the new start's busy.
    releaseClose();
    await expect(page.getByText('Stream closed.')).toBeVisible();
    await page.waitForTimeout(300);

    const exportDownload = page.waitForEvent('download', { timeout: 15_000 });
    await page
      .getByRole('button', { name: /Download segment CH 1/ })
      .first()
      .click();
    await expect(page.locator('.export-status')).toHaveText('succeeded', { timeout: 15_000 });
    const video = await exportDownload;
    expect(video.suggestedFilename()).toMatch(/\.mp4$/);
    expect(exportRequests).toHaveLength(1);

    // The download's stop-first cancelled the held registration, so it never
    // opens a device session or fetches recorded media.
    releaseRegistration();
    await page.waitForTimeout(600);
    expect(mediaAttempts()).toBe(0);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Play');
    await expect(page.locator('.transport-clock')).toHaveText('--:--:--');
    releaseWebrtc();
  });

  test('shows the timestamp while dragging and seeks on release', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await expect.poll(() => playbackRequests.length).toBe(0);
    await page.getByRole('button', { name: 'Reset' }).click();

    const track = page.locator('.timeline-track');
    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    if (!box) throw new Error('timeline is not visible');
    const y = box.y + box.height / 2;

    await page.mouse.move(box.x + box.width * dayRatio('1970-05-11T22:15:00Z'), y);
    await page.mouse.down();

    // The time appears as soon as the drag starts and follows the pointer.
    const label = page.locator('.timeline-drag-time');
    await expect(label).toBeVisible();
    await expectDragClockNear(page, '1970-05-11T22:15:00Z');

    await page.mouse.move(box.x + box.width * dayRatio('1970-05-11T23:50:00Z'), y, {
      steps: 8,
    });
    await expectDragClockNear(page, '1970-05-11T23:50:00Z');

    // The label stays inside the track at both edges rather than being clipped.
    await page.mouse.move(box.x + 1, y);
    await expect.poll(() => label.textContent()).toMatch(/^00:\d{2}:\d{2}$/);
    const leftLabelBox = await label.boundingBox();
    if (!leftLabelBox) throw new Error('drag timestamp is not visible at the left edge');
    expect(leftLabelBox.x).toBeGreaterThanOrEqual(box.x);

    await page.mouse.move(box.x + box.width - 1, y);
    await expect.poll(() => label.textContent()).toMatch(/^23:\d{2}:\d{2}$/);
    const rightLabelBox = await label.boundingBox();
    if (!rightLabelBox) throw new Error('drag timestamp is not visible at the right edge');
    expect(rightLabelBox.x + rightLabelBox.width).toBeLessThanOrEqual(box.x + box.width);

    await page.mouse.move(box.x + box.width * dayRatio('1970-05-11T23:50:00Z'), y);
    await expectDragClockNear(page, '1970-05-11T23:50:00Z');
    await page.mouse.up();
    await expect(label).toHaveCount(0);
    // Releasing still seeks exactly once to the time that was shown.
    await expect.poll(() => playbackRequests.length).toBe(1);
    const released = JSON.parse(playbackRequests[0] ?? '{}');
    expect(released.segmentStart).toBe(SEGMENT.start);
    expect(Math.abs(Date.parse(released.start) - Date.parse('1970-05-11T23:50:00Z'))).toBeLessThan(
      5_000,
    );
  });

  test('shows an indexed preview whose clock is the frame time', async ({ page }) => {
    await installMockEnvironment(page);

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await page.getByRole('button', { name: 'Reset' }).click();

    const track = page.locator('.timeline-track');
    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    if (!box) throw new Error('timeline is not visible');
    await page.mouse.move(
      box.x + box.width * dayRatio('1970-05-11T22:15:00Z'),
      box.y + box.height / 2,
    );

    const card = page.locator('.timeline-preview');
    await expect(card).toBeVisible();
    // The track clips overflow; the card must live outside it or it is invisible.
    await expect(page.locator('.timeline-track .timeline-preview')).toHaveCount(0);
    await expect(page.locator('.timeline-stage > .timeline-preview')).toHaveCount(1);
    await expect(card.locator('img')).toBeVisible();
    // The card shows the frame's source time, not the hovered time.
    await expect(card.locator('.timeline-preview-time')).toHaveText('22:15:00');
  });

  test('says "Preview not ready" instead of showing a neighbouring frame', async ({ page }) => {
    await installMockEnvironment(page, [SEGMENT, SECOND_SEGMENT, NEIGHBOUR_SEGMENT], {
      thumbnailMiss: true,
    });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await page.getByRole('button', { name: 'Reset' }).click();

    const track = page.locator('.timeline-track');
    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    if (!box) throw new Error('timeline is not visible');
    await page.mouse.move(
      box.x + box.width * dayRatio('1970-05-11T22:15:00Z'),
      box.y + box.height / 2,
    );

    const card = page.locator('.timeline-preview');
    await expect(card).toBeVisible();
    await expect(card).toContainText('Preview not ready');
    await expect(card.locator('img')).toHaveCount(0);
  });

  test('never starts a thumbnail pass from hover, selection, or playback', async ({ page }) => {
    await installMockEnvironment(page);
    const indexRequests: string[] = [];
    page.on('request', (request) => {
      if (/\/api\/recordings\/thumbnails\?/.test(request.url())) indexRequests.push(request.url());
    });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await page.getByRole('button', { name: 'Reset' }).click();

    const track = page.locator('.timeline-track');
    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    if (!box) throw new Error('timeline is not visible');
    await page.mouse.move(
      box.x + box.width * dayRatio('1970-05-11T22:15:00Z'),
      box.y + box.height / 2,
    );
    await page.locator('.recording-item').first().click();
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
    await page.waitForTimeout(300);

    expect(indexRequests).toEqual([]);
  });

  test('steps ten seconds and seeks to the clicked time', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await expect(page.locator('.recording-item')).toHaveCount(2);

    // The selected day's newest segment is ready; skipping opens it at +10 s.
    await expect.poll(() => playbackRequests.length).toBe(0);
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    const skipped = JSON.parse(playbackRequests[0] ?? '{}');
    expect(Date.parse(skipped.start) - Date.parse(SEGMENT.start)).toBe(10_000);
    expect(skipped.segmentStart).toBe(SEGMENT.start);

    // Clicking a timeline bar seeks to that x position inside the bar. Reset
    // first: opening the segment focuses the timeline on it.
    const reset = page.getByRole('button', { name: 'Reset' });
    await expect(reset).toBeEnabled();
    await reset.click();
    await clickTimeline(page, '1970-05-11T22:15:00Z');
    await expect.poll(() => playbackRequests.length).toBe(2);
    const clicked = JSON.parse(playbackRequests[1] ?? '{}');
    expect(clicked.segmentStart).toBe(SECOND_SEGMENT.start);
    expect(Date.parse(clicked.start)).toBeGreaterThan(Date.parse(SECOND_SEGMENT.start));
    expect(Date.parse(clicked.start)).toBeLessThan(Date.parse(SECOND_SEGMENT.end));
  });

  test('crosses into the previous recording when skipping back at its start', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await expect(page.locator('.recording-item')).toHaveCount(2);

    // The selected day's newest segment is ready but not yet open.
    await expect.poll(() => playbackRequests.length).toBe(0);

    // −10 s from the segment start falls in the gap after the previous
    // recording; the previous recording's end is the nearest playable time.
    await page.getByRole('button', { name: 'Back 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    const back = JSON.parse(playbackRequests[0] ?? '{}');
    expect(back.segmentStart).toBe(SECOND_SEGMENT.start);
    expect(back.start).toBe('1970-05-11T22:29:59Z');
  });

  test('starts a clicked segment from its beginning and stops the open one first', async ({
    page,
  }) => {
    const { playbackRequests, playbackStops } = await installMockEnvironment(page, [
      SEGMENT,
      SECOND_SEGMENT,
    ]);
    const calls: string[] = [];
    page.on('request', (request) => {
      const method = request.method();
      if (method !== 'POST' && method !== 'DELETE') return;
      const path = new URL(request.url()).pathname;
      if (path === '/api/playback' || path.startsWith('/api/playback/')) {
        calls.push(`${method} ${path}`);
      }
    });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();

    // The day opens on its newest segment without taking the device; clicking
    // the older row opens that recording from its own first second and plays.
    const older = page.locator('.recording-item', { hasText: '22:00:00' });
    await older.click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    expect(JSON.parse(playbackRequests[0] ?? '{}')).toMatchObject({
      channel: 1,
      start: SECOND_SEGMENT.start,
      segmentStart: SECOND_SEGMENT.start,
      playbackUri: SECOND_SEGMENT.playbackUri,
    });
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
    await expect(page.locator('.playback-overlay')).toHaveCount(0);
    await page.locator('video').evaluate((video) => {
      video.dataset.player = 'first';
    });

    // Clicking another segment stops the open one before registering the new
    // source, and mounts a fresh player at the new segment's first second.
    const newer = page.locator('.recording-item', { hasText: '23:44:22' });
    await newer.click();
    await expect.poll(() => playbackRequests.length).toBe(2);
    await expect.poll(() => playbackStops.length).toBe(1);
    expect(calls).toEqual([
      'POST /api/playback',
      'DELETE /api/playback/pb_1_1',
      'POST /api/playback',
    ]);
    expect(JSON.parse(playbackRequests[1] ?? '{}')).toMatchObject({
      start: SEGMENT.start,
      segmentStart: SEGMENT.start,
    });
    await expect(page.locator('video[data-player="first"]')).toHaveCount(0);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');

    // Clicking the segment that is already open restarts it too, from its
    // beginning, instead of resuming the old element where it stopped.
    await page.locator('video').evaluate((video) => {
      video.dataset.player = 'second';
    });
    await newer.click();
    await expect.poll(() => playbackRequests.length).toBe(3);
    await expect.poll(() => playbackStops.length).toBe(2);
    expect(calls.slice(3)).toEqual(['DELETE /api/playback/pb_1_2', 'POST /api/playback']);
    expect(JSON.parse(playbackRequests[2] ?? '{}')).toMatchObject({
      start: SEGMENT.start,
      segmentStart: SEGMENT.start,
    });
    await expect(page.locator('video[data-player="second"]')).toHaveCount(0);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
  });

  test('crosses into the next recording when skipping forward at its end', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page, [
      SEGMENT,
      SHORT_SEGMENT,
      FORWARD_SEGMENT,
    ]);

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    // Select the ten-second recording; it ends where the next one starts.
    await page.locator('.recording-item', { hasText: '22:00:00–22:00:10' }).click();
    await expect.poll(() => playbackRequests.length).toBe(1);

    // +10 s from its start lands in the next recording.
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(2);
    const forward = JSON.parse(playbackRequests[1] ?? '{}');
    expect(forward.segmentStart).toBe(FORWARD_SEGMENT.start);
    expect(forward.start).toBe('1970-05-11T22:00:10Z');
  });

  test('plays the next recording when the open one ends', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(
      page,
      [SEGMENT, SECOND_SEGMENT, FOLLOWING_SEGMENT],
      { echoSession: true },
    );

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await page.locator('.recording-item', { hasText: '22:00:00–22:30:00' }).click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    expect(JSON.parse(playbackRequests[0] ?? '{}').segmentStart).toBe(SECOND_SEGMENT.start);
    // Wait for the session to mount (the opening overlay clears when a frame
    // arrives) so the ended listener is attached to this element.
    await expect(page.locator('.playback-overlay')).toHaveCount(0);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');

    // The stream reaches the end of the selected recording; playback should
    // roll into the following one instead of stopping on a still frame.
    await stubBuffered(page, [[0, 1_800]]);
    await page.locator('.playback-video').evaluate((video: HTMLVideoElement) => {
      video.currentTime = 1_800;
      video.dispatchEvent(new Event('ended'));
    });

    await expect.poll(() => playbackRequests.length).toBe(2);
    expect(JSON.parse(playbackRequests[1] ?? '{}')).toMatchObject({
      start: FOLLOWING_SEGMENT.start,
      segmentStart: FOLLOWING_SEGMENT.start,
      playbackUri: FOLLOWING_SEGMENT.playbackUri,
    });
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');
  });

  test('falls back to the newest recorded day when the device day is empty', async ({ page }) => {
    await installMockEnvironment(page);
    // The device clock says May 14, but the archive only reaches May 12.
    const health = healthDocument({
      checkedAt: '2026-11-30T18:00:00.000Z',
      skewSeconds: -1784300000,
    });
    health.clock.deviceTime = '1970-05-14T00:30:00-07:00';
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(health),
      }),
    );

    await page.goto('/playback');
    await expect(page.getByRole('gridcell', { name: /12.*has recordings/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('.recording-item')).toHaveCount(1);
    await expect(page.locator('.recording-item').first()).toHaveAttribute('aria-pressed', 'true');
  });

  test('opens a deep-linked channel and time from an event', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);

    await page.goto(
      '/playback?channel=2&start=1970-05-12T00:10:00.000Z&end=1970-05-12T00:22:21.000Z&autoplay=1',
    );

    await expect(page.locator('.calendar-month')).toHaveText('May 1970');
    await expect(page.locator('select[aria-label="Playback channel"]').first()).toHaveValue('2');
    await expect(page.locator('.transport-clock')).toHaveText('00:10:00');
    await expect(page.locator('.recording-item').first()).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => playbackRequests.length).toBe(1);
    expect(JSON.parse(playbackRequests[0] ?? '{}')).toMatchObject({
      start: '1970-05-12T00:10:00Z',
      segmentStart: SEGMENT.start,
      playbackUri: SEGMENT.playbackUri,
    });
  });

  test('jumps to the newest recording and recovers from an empty archive', async ({ page }) => {
    await installMockEnvironment(page);

    await page.goto('/playback');
    await page.getByRole('button', { name: 'Latest' }).click();

    await expect(page.locator('.calendar-month')).toHaveText('May 1970');
    await expect(page.locator('.transport-clock')).toHaveText('23:44:22');

    // An empty archive walk ends with a clear next action, not a blank grid.
    // Reload so the earlier month cache does not answer the new search.
    await page.route('**/api/recordings/days*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ days: [], recordType: 'time' }),
      }),
    );
    await page.reload();
    await expect(page.getByRole('button', { name: 'Latest' })).toBeVisible();
    await page.getByRole('button', { name: 'Latest' }).click();
    await expect(page.getByRole('heading', { name: 'No recordings found' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
  });

  test('shows the stream-closing toast until the close is confirmed, across pages', async ({
    page,
  }) => {
    // The DELETE gate starts open (a fast close) and is held for the
    // cross-page leg below, so both lifetimes are observable: the toast
    // stays visible for its minimum display even when the close confirms
    // immediately, and while held it survives the 5 s mark and a page
    // transition, disappearing only on confirmation.
    let releaseClose: () => void = () => undefined;
    let closeGate = Promise.resolve();
    const { playbackRequests } = await installMockEnvironment(page, undefined, {
      playbackDeleteGate: () => closeGate,
    });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.locator('.transport-play').click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');

    const closingToast = page.getByText('Waiting for stream to close…');
    const closedToast = page.getByText('Stream closed.');

    // Playback navigation (day change) stops the open stream first. The
    // DELETE confirms almost immediately here: the toast switches to its
    // confirmed message for the minimum-display tail, then clears.
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await page.waitForTimeout(1_000);
    await expect(closedToast).toBeVisible();
    await expect(closedToast).toBeHidden();

    // Reopen, then leave for Live with the DELETE held open: the toast
    // started by the playback unmount cleanup shows on the destination
    // page and outlasts 5 s because the close is not yet confirmed.
    closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    await page.locator('.transport-play').click();
    await expect.poll(() => playbackRequests.length).toBe(2);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Pause');

    await page.getByRole('link', { name: 'Live' }).click();
    await expect(page.getByRole('heading', { name: 'Live', exact: true })).toBeVisible();
    await expect(closingToast).toBeVisible();
    await page.waitForTimeout(5_500);
    await expect(closingToast).toBeVisible();
    releaseClose();
    await expect(closingToast).toBeHidden();
  });

  test('seeks locally inside the buffered range without restarting', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);
    await openPausedAtSegmentStart(page);
    await expect.poll(() => playbackRequests.length).toBe(1);

    await stubBuffered(page, [[0, 600]]);
    const clockBefore = await page.locator('.transport-clock').textContent();
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();

    // The clock jumps locally; no new playback session is opened.
    await expect(page.locator('.transport-clock')).not.toHaveText(clockBefore ?? '');
    await page.waitForTimeout(600);
    await expect.poll(() => playbackRequests.length).toBe(1);
  });

  test('restarts the session when the seek target is outside the buffer', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);
    await openPausedAtSegmentStart(page);
    await expect.poll(() => playbackRequests.length).toBe(1);

    await stubBuffered(page, [[0, 5]]);
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(2);
  });

  test('restarts when the target is within the buffered-range tail margin', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);
    await openPausedAtSegmentStart(page);
    await expect.poll(() => playbackRequests.length).toBe(1);

    // The target (~10 s in) is inside [0, 10.2] but within 0.5 s of its end.
    await stubBuffered(page, [[0, 10.2]]);
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(2);
  });

  test('restarts when the target is within the buffered-range head margin', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);
    await openPausedAtSegmentStart(page);
    await expect.poll(() => playbackRequests.length).toBe(1);

    // The target (~10 s in) precedes the range start plus its 0.5 s margin.
    await stubBuffered(page, [[11.8, 600]]);
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(2);
  });

  test('seeks locally in a later buffered range', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);
    await openPausedAtSegmentStart(page);
    await expect.poll(() => playbackRequests.length).toBe(1);

    await stubBuffered(page, [
      [0, 5],
      [8, 600],
    ]);
    const clockBefore = await page.locator('.transport-clock').textContent();
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();

    await expect(page.locator('.transport-clock')).not.toHaveText(clockBefore ?? '');
    await page.waitForTimeout(600);
    await expect.poll(() => playbackRequests.length).toBe(1);
  });

  test('does not show the stream-closing toast for a seek replacement', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page);
    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.locator('.transport-play').click();
    await expect.poll(() => playbackRequests.length).toBe(1);

    // Skipping restarts the session: the old stream's stop is superseded,
    // so no "waiting for stream to close" episode is shown for it.
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(2);
    await page.waitForTimeout(800);
    await expect(page.getByText('Waiting for stream to close…')).toHaveCount(0);
  });

  test('recorded failure after one attempt offers a manual retry only', async ({ page }) => {
    const { mediaAttempts, mediaPaths, playbackRequests } = await installMockEnvironment(
      page,
      undefined,
      {
        mediaFailure: true,
      },
    );
    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.locator('.transport-play').click();

    await expect(page.locator('.playback-overlay')).toContainText('Playback unavailable');
    await expect.poll(() => mediaAttempts()).toBe(1);
    await expect.poll(() => playbackRequests.length).toBe(1);
    // No automatic reconnect loop: the attempt count stays at one well past
    // the first live backoff delays.
    await page.waitForTimeout(2_500);
    await expect.poll(() => mediaAttempts()).toBe(1);
    await expect.poll(() => playbackRequests.length).toBe(1);

    // Retry reopens the session (a new playback POST) instead of re-hitting
    // the same dead media URL.
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.poll(() => playbackRequests.length).toBe(2);
    expect(JSON.parse(playbackRequests[1] ?? '{}')).toMatchObject({
      start: SEGMENT.start,
      segmentStart: SEGMENT.start,
      playbackUri: SEGMENT.playbackUri,
    });
    await expect.poll(() => mediaAttempts()).toBe(2);
    await expect(page.locator('.playback-overlay')).toContainText('Playback unavailable');
    // The retry fetched a new session's mediaPath, not the first dead URL.
    expect(mediaPaths).toEqual(['/media/pb_1_1.mp4', '/media/pb_1_2.mp4']);
  });

  test('retry after a mid-segment failure reopens at the last position', async ({ page }) => {
    const { mediaAttempts, mediaPaths, playbackRequests } = await installMockEnvironment(
      page,
      undefined,
      // First session is WebRTC (no mediaPath) and plays; the seek restart
      // and the retry after it fail on recorded media.
      { mediaPathOnPost: (postIndex) => postIndex >= 2 },
    );

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await expect(page.locator('.recording-item')).toHaveCount(2);

    // Open the segment paused 10 s in (first POST, WebRTC), then stub the
    // buffer so the next skip must restart the session mid-segment.
    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    await expect(page.locator('.transport-play')).toHaveAttribute('aria-label', 'Play');
    await stubBuffered(page, [[0, 5]]);

    await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
    await expect.poll(() => playbackRequests.length).toBe(2);
    await expect(page.locator('.playback-overlay')).toContainText('Playback unavailable');
    await expect.poll(() => mediaAttempts()).toBe(1);
    expect(mediaPaths).toEqual(['/media/pb_1_2.mp4']);
    const failedStart = JSON.parse(playbackRequests[1] ?? '{}').start as string;
    // Mid-segment: the failed session was opened well past the segment start.
    expect(Date.parse(failedStart) - Date.parse(SEGMENT.start)).toBeGreaterThanOrEqual(5_000);

    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.poll(() => playbackRequests.length).toBe(3);
    const retried = JSON.parse(playbackRequests[2] ?? '{}');
    // Position preserved: the retry reopens at exactly the failed position,
    // and fetches the new session's mediaPath rather than the dead one.
    expect(retried.start).toBe(failedStart);
    expect(retried.segmentStart).toBe(SEGMENT.start);
    await expect.poll(() => mediaAttempts()).toBe(2);
    expect(mediaPaths).toEqual(['/media/pb_1_2.mp4', '/media/pb_1_3.mp4']);
  });

  test('shows an error and Try again when the days request fails, then recovers', async ({
    page,
  }) => {
    await installMockEnvironment(page);
    let allowDays = false;
    let daysRequests = 0;
    await page.route('**/api/recordings/days*', async (route) => {
      daysRequests += 1;
      if (!allowDays) {
        return route.fulfill({ status: 500, body: '{"error":"boom"}' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ days: [11, 12], recordType: 'time' }),
      });
    });

    await page.goto('/playback');
    await expect(page.getByText('Could not read the archive for May 1970.')).toBeVisible();
    await expect(page.locator('.calendar-grid')).toHaveCount(0);
    await expect(page.getByText('0 days with recordings this month.')).toHaveCount(0);
    // Month navigation stays usable from the error panel when there is no data.
    await expect(page.locator('.calendar-month')).toHaveText('May 1970');
    await expect(page.getByRole('button', { name: 'Previous month' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Next month' })).toBeVisible();
    const requestsBeforeRetry = daysRequests;
    expect(requestsBeforeRetry).toBeGreaterThan(0);

    allowDays = true;
    await page.getByRole('button', { name: 'Try again', exact: true }).click();

    // The recovered calendar is for the requested month, on the device day.
    await expect(page.locator('.calendar-month')).toHaveText('May 1970');
    await expect(page.getByRole('gridcell', { name: /12.*has recordings/ })).toBeVisible();
    await waitForDeviceDay(page);
    await expect(page.getByText('Could not read the archive for May 1970.')).toHaveCount(0);
    expect(daysRequests).toBeGreaterThan(requestsBeforeRetry);
  });

  test('shows an error and Try again when the recording search fails, then recovers', async ({
    page,
  }) => {
    await installMockEnvironment(page);
    let allowSearch = false;
    await page.route(/\/api\/recordings\?/, async (route) => {
      if (!allowSearch) {
        return route.fulfill({ status: 500, body: '{"error":"boom"}' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [SEGMENT, SECOND_SEGMENT],
          window: { start: '1970-05-10T00:00:00Z', end: '1970-05-13T23:59:59Z' },
          cursor: null,
        }),
      });
    });

    await page.goto('/playback');
    const panel = page.locator('.playback-recordings');
    await expect(panel.getByText('Could not read the archive for May 1970.')).toBeVisible();
    await expect(panel.getByRole('alert')).toBeVisible();

    allowSearch = true;
    await panel.getByRole('button', { name: 'Try again', exact: true }).click();

    await expect(panel.locator('.recording-item').first()).toContainText('23:44:22');
    await expect(panel.getByText('Could not read the archive for May 1970.')).toHaveCount(0);
  });

  test('cancel stops a connecting recorded attempt', async ({ page }) => {
    let releaseMedia: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseMedia = resolve;
    });
    const { mediaAttempts } = await installMockEnvironment(page, undefined, {
      mediaGate: () => gate,
    });
    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.locator('.transport-play').click();

    const cancel = page.getByRole('button', { name: 'Cancel opening recording' });
    await expect(cancel).toBeVisible();
    await expect(page.locator('.playback-overlay')).toContainText('Opening recording…');
    await page.waitForTimeout(1_200);
    await expect(page.locator('.playback-overlay')).toContainText(/\d{2}:\d{2}/);

    await cancel.click();
    await expect(page.locator('.playback-overlay')).toContainText('Ready to play');
    await expect.poll(() => mediaAttempts()).toBe(1);
    releaseMedia();
  });

  test('flags a corrupt segment in its row without blocking playback', async ({ page }) => {
    const { playbackRequests } = await installMockEnvironment(page, [
      SEGMENT,
      { ...SECOND_SEGMENT, corrupt: true },
      { ...FORWARD_SEGMENT, corrupt: false },
    ]);

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await expect(page.locator('.recording-item')).toHaveCount(3);

    // The corrupt:true row shows the badge inside the row; rows with corrupt
    // absent (SEGMENT) or false (FORWARD_SEGMENT) do not.
    const corruptRow = page.locator('.recording-row', { hasText: '22:00:00–22:30:00' });
    await expect(corruptRow.getByText('Corrupt', { exact: true })).toBeVisible();
    await expect(
      page.locator('.recording-row', { hasText: '23:44:22' }).getByText('Corrupt'),
    ).toHaveCount(0);
    await expect(
      page.locator('.recording-row', { hasText: '22:00:10–23:00:00' }).getByText('Corrupt'),
    ).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^CH 1 · 22:00:00–22:30:00/ })).toBeVisible();

    // Marking is informational: clicking the row still attempts playback.
    await corruptRow.locator('.recording-item').click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    expect(JSON.parse(playbackRequests[0] ?? '{}')).toMatchObject({
      playbackUri: SECOND_SEGMENT.playbackUri,
    });
  });

  test('keeps a 16:9 stage across states with the timeline above the fold', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    let releaseRecordings: () => void = () => undefined;
    const recordingsGate = new Promise<void>((resolve) => {
      releaseRecordings = resolve;
    });
    let releaseWebrtc: () => void = () => undefined;
    const webrtcGate = new Promise<void>((resolve) => {
      releaseWebrtc = resolve;
    });
    await installMockEnvironment(page, undefined, { webrtcGate: () => webrtcGate });
    // Hold the segment search so the no-selection stage stays on screen long
    // enough to measure.
    await page.route(/\/api\/recordings\?/, async (route) => {
      await recordingsGate;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [SEGMENT, SECOND_SEGMENT, NEIGHBOUR_SEGMENT],
          window: { start: '1970-05-10T00:00:00Z', end: '1970-05-13T23:59:59Z' },
          cursor: null,
        }),
      });
    });

    await page.goto('/playback');
    const stage = page.locator('.playback-stage');
    const measure = async () => {
      const box = await stage.boundingBox();
      if (!box) throw new Error('playback stage is not visible');
      return box;
    };

    await expect(page.locator('.playback-overlay')).toContainText('Select a recording');
    const empty = await measure();

    releaseRecordings();
    await waitForDeviceDay(page);
    await expect(page.locator('.playback-overlay')).toContainText('Ready to play');
    const ready = await measure();

    await page.locator('.transport-play').click();
    await expect(page.locator('.playback-overlay')).toContainText('Opening recording…');
    const opening = await measure();

    releaseWebrtc();
    await expect(page.locator('.playback-overlay')).toHaveCount(0);
    const playing = await measure();

    for (const box of [ready, opening, playing]) {
      expect(Math.abs(box.height - empty.height)).toBeLessThanOrEqual(1);
      expect(box.height).toBeGreaterThanOrEqual(200);
      expect(box.height).toBeLessThanOrEqual(1080 * 0.42 + 1);
      const ratio = box.width / box.height;
      expect(ratio).toBeGreaterThan(1.7);
      expect(ratio).toBeLessThan(1.85);
    }

    // The timeline is reachable without scrolling at desktop size.
    const track = page.locator('.timeline-track');
    await expect(track).toBeInViewport();
    const trackBox = await track.boundingBox();
    if (!trackBox) throw new Error('timeline is not visible');
    expect(trackBox.y + trackBox.height).toBeLessThanOrEqual(1080);
  });

  test('seeks with ArrowLeft/ArrowRight outside text controls and ignores handled keys', async ({
    page,
  }) => {
    const { playbackRequests } = await installMockEnvironment(page);
    await openPausedAtSegmentStart(page);
    await expect.poll(() => playbackRequests.length).toBe(1);
    // openPausedAtSegmentStart ends by clicking the Play/Pause button, so the
    // button (not the page body) has focus here.
    const clockSeconds = async () => {
      const text = (await page.locator('.transport-clock').textContent()) ?? '';
      const [hours, minutes, seconds] = text.split(':').map(Number);
      return (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
    };

    // Buffer the open session so ±10 s seeks stay local; the clock is the
    // signal that the global listener acted on the focused button.
    await stubBuffered(page, [[0, 600]]);
    const beforeRight = await clockSeconds();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await clockSeconds()) - beforeRight).toBe(10);
    // Step once more so a step back lands inside the buffered range margin.
    const beforeSecondRight = await clockSeconds();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await clockSeconds()) - beforeSecondRight).toBe(10);
    const beforeLeft = await clockSeconds();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await clockSeconds()) - beforeLeft).toBe(-10);
    expect(playbackRequests.length).toBe(1);

    // A focused select keeps its own arrow behaviour: no seek fires.
    const beforeSelect = await clockSeconds();
    await page.getByLabel('Playback speed').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(500);
    expect(await clockSeconds()).toBe(beforeSelect);
    expect(playbackRequests.length).toBe(1);

    // The timeline handles the arrows itself; the window listener must not
    // seek a second time on the same key. Empty buffered ranges force the
    // restart path, so a double-handled key shows up as a second POST.
    await stubBuffered(page, []);
    await page.locator('.timeline-track').focus();
    const postsBeforeTimeline = playbackRequests.length;
    await page.locator('.timeline-track').press('ArrowRight');
    await expect.poll(() => playbackRequests.length).toBe(postsBeforeTimeline + 1);
    await page.waitForTimeout(600);
    expect(playbackRequests.length).toBe(postsBeforeTimeline + 1);
  });

  test('starts the first hover preview promptly and coalesces a drag burst', async ({ page }) => {
    await installMockEnvironment(page);
    // Slow the frame response so a drag burst overlaps one in-flight request.
    await page.route(/\/api\/recordings\/thumbnail\?/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return route.fulfill({
        status: 200,
        contentType: 'image/jpeg',
        headers: { 'x-thumbnail-time': '1970-05-11T22:15:00Z' },
        body: JPEG,
      });
    });
    const thumbnailRequests: number[] = [];
    page.on('request', (request) => {
      if (/\/api\/recordings\/thumbnail\?/.test(request.url())) thumbnailRequests.push(Date.now());
    });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await page.getByRole('button', { name: 'Reset' }).click();

    const track = page.locator('.timeline-track');
    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    if (!box) throw new Error('timeline is not visible');
    const y = box.y + box.height / 2;
    const xAt = (iso: string) => box.x + box.width * dayRatio(iso);

    const movedAt = Date.now();
    await page.mouse.move(xAt('1970-05-11T22:15:00Z'), y);
    await expect.poll(() => thumbnailRequests.length, { timeout: 1_500 }).toBeGreaterThanOrEqual(1);
    expect((thumbnailRequests[0] ?? Date.now()) - movedAt).toBeLessThan(750);
    await expect(page.locator('.timeline-preview img')).toBeVisible();

    const beforeDrag = thumbnailRequests.length;
    await page.mouse.move(xAt('1970-05-11T22:02:00Z'), y);
    await page.mouse.down();
    await page.mouse.move(xAt('1970-05-11T22:28:00Z'), y, { steps: 20 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    const burst = thumbnailRequests.length - beforeDrag;
    expect(burst).toBeGreaterThanOrEqual(1);
    expect(burst).toBeLessThanOrEqual(3);
  });

  test('disables Previous and Next at the day edges and enables both mid-list', async ({
    page,
  }) => {
    const { playbackRequests } = await installMockEnvironment(page, [
      SEGMENT,
      SECOND_SEGMENT,
      FOLLOWING_SEGMENT,
    ]);
    const previous = page.getByRole('button', { name: 'Previous segment' });
    const next = page.getByRole('button', { name: 'Next segment' });

    await page.goto('/playback');
    await waitForDeviceDay(page);
    await page.getByRole('gridcell', { name: /11.*has recordings/ }).click();
    await expect(page.locator('.recording-item')).toHaveCount(3);

    // The newest segment is selected at its start: no newer neighbour exists.
    await expect(next).toBeDisabled();
    await expect(previous).toBeEnabled();

    // Step to the middle segment: both directions have a neighbour.
    await previous.click();
    await expect.poll(() => playbackRequests.length).toBe(1);
    await expect(next).toBeEnabled();
    await expect(previous).toBeEnabled();

    // Step to the oldest segment at its start: nothing older remains.
    await previous.click();
    await expect.poll(() => playbackRequests.length).toBe(2);
    await expect(next).toBeEnabled();
    await expect(previous).toBeDisabled();
  });
});
