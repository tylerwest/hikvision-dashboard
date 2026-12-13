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
  const startMs = Date.parse('2026-12-03T11:59:00.000Z') - index * 30_000;
  return {
    id: `event-${index}`,
    channel: 1,
    kind: 'recording',
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + 15_000).toISOString(),
    codec: 'H.264-BP',
    playbackUri: `rtsp://192.0.2.10/Streaming/tracks/101/?name=${index}`,
    source,
  };
}

const EVENT_SOURCES = ['continuous', 'motion', 'alarm', 'manual', 'unknown'] as const;
const EVENTS = Array.from({ length: 25 }, (_, index) => event(index, EVENT_SOURCES[index % 5]!));

interface EventsPayload {
  items?: ReturnType<typeof event>[];
  failedChannels?: number[];
  window?: { start: string; end: string; minutes: number } | null;
  status?: number;
  delayMs?: number;
}

async function installEventsMocks(page: Page, payloads?: EventsPayload[]) {
  const requests: string[] = [];
  let eventsCall = 0;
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
  await page.route('**/api/warnings', (route) =>
    json(route, { warnings: [], incomplete: false, unavailable: [] }),
  );
  await page.route('**/api/events**', async (route) => {
    const url = new URL(route.request().url());
    const minutes = Number(url.searchParams.get('minutes') ?? '15');
    requests.push(`minutes=${minutes}`);
    const planned = payloads ? payloads[Math.min(eventsCall++, payloads.length - 1)] : undefined;
    if (planned?.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, planned.delayMs));
    }
    if (planned?.status) {
      return route.fulfill({
        status: planned.status,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'mock failure' }),
      });
    }
    return json(route, {
      polledAt: '2026-12-03T12:00:00.000Z',
      pollIntervalSeconds: 45,
      latencySeconds: 45,
      realtime: false,
      window:
        planned?.window !== undefined
          ? planned.window
          : {
              start: '2026-12-03T11:45:00.000Z',
              end: '2026-12-03T12:00:00.000Z',
              minutes,
            },
      items: planned?.items ?? EVENTS,
      failedChannels: planned?.failedChannels ?? [],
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

  test('shows channels that could not be searched but keeps the rows found', async ({ page }) => {
    const { requests } = await installEventsMocks(page, [
      { items: EVENTS.slice(0, 2), failedChannels: [2, 5] },
    ]);
    await page.goto('/events');

    const notice = page.getByTestId('events-search-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Could not search CH 2 and 5.');
    await expect(page.locator('.event-row')).toHaveCount(2);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('2');

    const before = requests.length;
    await notice.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => requests.length).toBeGreaterThan(before);
  });

  test('does not claim no recordings when every channel could not be searched', async ({
    page,
  }) => {
    await installEventsMocks(page, [{ items: [], failedChannels: [1, 2] }]);
    await page.goto('/events');

    await expect(page.getByTestId('events-empty')).toContainText(
      'The archive could not be read for CH 1 and 2.',
    );
    await expect(page.getByTestId('events-search-notice')).toContainText(
      'The archive could not be read for CH 1 and 2.',
    );
    await expect(page.getByTestId('events-empty')).toHaveAttribute('role', 'alert');
    await expect(page.getByTestId('events-empty')).not.toContainText('No recordings in the last');
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.locator('.event-row')).toHaveCount(0);
  });

  test('prunes rows that fall outside the window on the next poll', async ({ page }) => {
    await installEventsMocks(page, [
      { items: [EVENTS[0]!], failedChannels: [2] },
      {
        items: [],
        failedChannels: [],
        window: {
          start: '2026-12-03T12:00:00.000Z',
          end: '2026-12-03T12:15:00.000Z',
          minutes: 15,
        },
      },
    ]);
    await page.goto('/events');

    await expect(page.locator('.event-row')).toHaveCount(1);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('1');

    await page
      .getByTestId('events-search-notice')
      .getByRole('button', { name: 'Try again' })
      .click();

    await expect(page.locator('.event-row')).toHaveCount(0);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('0');
    await expect(page.getByTestId('events-empty')).toContainText(
      'No recordings in the last 15 minutes.',
    );
  });

  test('single-channel notice names that channel', async ({ page }) => {
    await installEventsMocks(page, [{ items: [EVENTS[0]!], failedChannels: [4] }]);
    await page.goto('/events');

    await expect(page.getByTestId('events-search-notice')).toContainText('Could not search CH 4.');
    await expect(page.locator('.event-row')).toHaveCount(1);
  });

  test('re-poll with the same rows plus one new adds no duplicates and stays newest first', async ({
    page,
  }) => {
    const newest = event(-1, 'motion');
    await installEventsMocks(page, [
      { items: EVENTS.slice(0, 2), failedChannels: [2] },
      { items: [EVENTS[1]!, EVENTS[0]!, newest], failedChannels: [2] },
    ]);
    await page.goto('/events');

    await expect(page.locator('.event-row')).toHaveCount(2);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('2');

    await page
      .getByTestId('events-search-notice')
      .getByRole('button', { name: 'Try again' })
      .click();

    await expect(page.locator('.event-row')).toHaveCount(3);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('3');
    await expect(page.locator('.event-row').first()).toContainText('11:59:30');
  });

  test('keeps a recording that started before the window but overlaps it', async ({ page }) => {
    const overlapping = {
      ...EVENTS[0]!,
      id: 'event-overlap',
      start: '2026-12-03T11:44:00.000Z',
      end: '2026-12-03T11:46:00.000Z',
      playbackUri: 'rtsp://192.0.2.10/Streaming/tracks/101/?name=overlap',
    };
    await installEventsMocks(page, [{ items: [overlapping] }]);
    await page.goto('/events');

    await expect(page.locator('.event-row')).toHaveCount(1);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('1');
  });

  test('returns to page 1 of 1 when pruning drops below one page', async ({ page }) => {
    await installEventsMocks(page, [
      { items: EVENTS, failedChannels: [2] },
      {
        items: EVENTS.slice(0, 3),
        failedChannels: [],
        window: {
          start: '2026-12-03T11:58:00.000Z',
          end: '2026-12-03T12:00:00.000Z',
          minutes: 15,
        },
      },
    ]);
    await page.goto('/events');

    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByText('Page 3 of 3')).toBeVisible();

    await page
      .getByTestId('events-search-notice')
      .getByRole('button', { name: 'Try again' })
      .click();

    await expect(page.getByText('Page 1 of 1')).toBeVisible();
    await expect(page.locator('.event-row')).toHaveCount(3);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('3');
  });

  test('clears rows and asks to try again when the poll has no window', async ({ page }) => {
    await installEventsMocks(page, [
      { items: [EVENTS[0]!], failedChannels: [2] },
      { items: [], failedChannels: [], window: null },
    ]);
    await page.goto('/events');

    await expect(page.locator('.event-row')).toHaveCount(1);

    await page
      .getByTestId('events-search-notice')
      .getByRole('button', { name: 'Try again' })
      .click();

    await expect(page.locator('.event-row')).toHaveCount(0);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('0');
    await expect(page.getByTestId('events-empty')).toContainText('The archive could not be read.');
    await expect(page.getByTestId('events-empty')).not.toContainText('No recordings in the last');
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  test('keeps the rows and reports a failed refresh when a later poll errors', async ({ page }) => {
    await installEventsMocks(page, [{ items: [EVENTS[0]!], failedChannels: [2] }, { status: 500 }]);
    await page.goto('/events');

    await expect(page.locator('.event-row')).toHaveCount(1);

    await page
      .getByTestId('events-search-notice')
      .getByRole('button', { name: 'Try again' })
      .click();

    await expect(page.getByTestId('events-search-notice')).toContainText('Could not refresh.');
    await expect(page.locator('.event-row')).toHaveCount(1);
    await expect(page.getByRole('heading', { name: 'Events unavailable' })).toHaveCount(0);
  });

  test('shows checking (never an empty claim or stale rows) while a new window loads', async ({
    page,
  }) => {
    await installEventsMocks(page, [
      {
        items: EVENTS,
        window: {
          start: '2026-12-03T11:45:00.000Z',
          end: '2026-12-03T12:00:00.000Z',
          minutes: 15,
        },
      },
      {
        items: EVENTS.slice(0, 3),
        window: {
          start: '2026-12-03T11:00:00.000Z',
          end: '2026-12-03T12:00:00.000Z',
          minutes: 60,
        },
        delayMs: 2_000,
      },
    ]);
    await page.goto('/events');
    await expect(page.locator('.event-row')).toHaveCount(10);

    await page.getByRole('button', { name: '60 min' }).click();

    // While the 60-minute poll is in flight the pane must say it is
    // checking, not claim there are no recordings, and show no stale rows.
    await expect(page.getByTestId('events-checking')).toContainText(
      'Checking the last 60 minutes…',
    );
    await expect(page.getByTestId('events-empty')).toHaveCount(0);
    await expect(page.getByText('No recordings in the last 60 minutes.')).toHaveCount(0);
    await expect(page.locator('.event-row')).toHaveCount(0);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('—');

    await expect(page.locator('.event-row')).toHaveCount(3);
    await expect(page.getByTestId('events-checking')).toHaveCount(0);
    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('3');
  });

  test('caps merged rows at the API 200-item policy', async ({ page }) => {
    const baseMs = Date.parse('2026-12-03T11:59:00.000Z');
    const many = Array.from({ length: 205 }, (_, index) => ({
      ...EVENTS[0]!,
      id: `event-cap-${index}`,
      start: new Date(baseMs - index * 1_000).toISOString(),
      end: new Date(baseMs - index * 1_000 + 500).toISOString(),
      playbackUri: `rtsp://192.0.2.10/Streaming/tracks/101/?name=cap-${index}`,
    }));
    await installEventsMocks(page, [
      {
        items: many,
        window: {
          start: '2026-12-03T11:00:00.000Z',
          end: '2026-12-03T12:00:00.000Z',
          minutes: 15,
        },
      },
    ]);
    await page.goto('/events');

    await expect(
      page.getByRole('region', { name: 'Event status' }).locator('.health-value'),
    ).toHaveText('200');
    await expect(page.getByText('Page 1 of 20')).toBeVisible();
  });
});
