import { expect, test, type Page, type Route } from '@playwright/test';

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const WEB_HOST = new URL(WEB_URL).hostname;

const HEALTH_DOC = {
  degraded: false,
  checkedAt: '2026-12-03T12:00:00.000Z',
  device: { model: 'TEST-NVR-MODEL', firmware: 'TEST-FIRMWARE', deviceType: 'NVR' },
  clock: {
    deviceTime: '2026-12-03T12:00:00-07:00',
    serverTime: '2026-12-03T19:00:00.000Z',
    skewSeconds: 0,
    ok: true,
  },
  storage: {
    status: 'ok',
    capacityMb: 953869,
    freeMb: 0,
    usedMb: 953869,
    workMode: 'quota',
    rolling: true,
    ok: true,
  },
  channels: [
    { id: 1, name: 'Front Door', online: true, main: 101, sub: 102 },
    { id: 2, name: 'Back Door', online: true, main: 201, sub: 202 },
  ],
  media: { reachable: true, checkedAt: '2026-12-03T12:00:00.000Z' },
  warnings: [],
};

function event(index: number, source: 'continuous' | 'motion' | 'alarm' | 'manual' | 'unknown') {
  const startMs = Date.parse('2026-12-03T11:59:00.000Z') - index * 60_000;
  return {
    id: `event-${index}`,
    channel: 1,
    kind: 'recording',
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + 30_000).toISOString(),
    codec: 'H.264-BP',
    playbackUri: `rtsp://192.0.2.10/Streaming/tracks/101/?name=${index}`,
    source,
  };
}

const EVENT_SOURCES = ['continuous', 'motion', 'alarm', 'manual', 'unknown'] as const;
const EVENTS = Array.from({ length: 25 }, (_, index) => event(index, EVENT_SOURCES[index % 5]!));

async function installEventsMocks(page: Page) {
  const requests: string[] = [];
  const json = (route: Route, body: unknown) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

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
    json(route, {
      user: { name: 'admin' },
      csrfToken: 'mock-csrf',
      expiresAt: '2026-12-04T12:00:00.000Z',
    }),
  );
  await page.route('**/api/health', (route) => json(route, HEALTH_DOC));
  await page.route('**/api/system/throughput', (route) =>
    json(route, { networkRxBytesPerSecond: 12_500_000, sampledAt: new Date().toISOString() }),
  );
  await page.route('**/api/channels', (route) => json(route, HEALTH_DOC.channels));
  await page.route('**/api/streams', (route) =>
    json(route, {
      publicBase: WEB_URL,
      whepPath: '/media/webrtc',
      msePath: '/media/stream.mp4',
      hlsPath: '/media/stream.m3u8',
    }),
  );
  await page.route('**/api/warnings', (route) => json(route, []));
  await page.route('**/api/events**', (route) => {
    const url = new URL(route.request().url());
    const minutes = Number(url.searchParams.get('minutes') ?? '15');
    requests.push(`minutes=${minutes}`);
    return json(route, {
      polledAt: '2026-12-03T12:00:00.000Z',
      pollIntervalSeconds: 45,
      latencySeconds: 45,
      realtime: false,
      window: {
        start: '2026-12-03T11:45:00.000Z',
        end: '2026-12-03T12:00:00.000Z',
        minutes,
      },
      items: EVENTS,
      failedChannels: [],
    });
  });

  return { requests };
}

test.describe('Events pane (mocked device)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Mocked events checks run on Chromium',
  );

  test('pages ten rows at a time and resets when the window changes', async ({ page }) => {
    const { requests } = await installEventsMocks(page);
    await page.goto('/events');

    await expect(page.getByRole('heading', { name: 'Events', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: '15 min' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(requests[0]).toBe('minutes=15');
    await expect(page.locator('.event-row')).toHaveCount(10);
    await expect(page.getByText('Page 1 of 3')).toBeVisible();
    await expect(page.locator('.event-source').first()).toHaveText('Continuous');

    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByText('Page 2 of 3')).toBeVisible();
    await expect(page.locator('.event-row').first()).toContainText('CH 1');

    await page.getByRole('button', { name: '60 min' }).click();
    await expect(page.getByRole('button', { name: '60 min' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByText('Page 1 of 3')).toBeVisible();
    await expect.poll(() => requests.at(-1)).toBe('minutes=60');
  });
});
