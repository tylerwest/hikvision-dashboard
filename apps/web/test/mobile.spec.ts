import { expect, test, type Page, type Route } from '@playwright/test';
import { healthDocument } from './fixtures/health';

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const WEB_HOST = new URL(WEB_URL).hostname;

const HEALTH_DOC = healthDocument({
  channels: [{ id: 1, name: 'Front Door', online: true, main: 101, sub: 102 }],
});

const CHANNEL = {
  id: 1,
  name: 'Front Door',
  online: true,
  sourceIp: '192.0.2.6',
  streams: { main: 'ch1_main', sub: 'ch1_sub' },
  streamParams: { main: null, sub: null },
  snapshotUrl: '/api/channels/1/snapshot',
};

async function installMocks(page: Page) {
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

  const json = (route: Route, body: unknown) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const documents: Record<string, unknown> = {
      '/api/health': HEALTH_DOC,
      '/api/channels': [CHANNEL],
      '/api/streams': {
        publicBase: 'http://127.0.0.1:19999',
        whepPath: '/api/webrtc',
        msePath: '/api/stream.mp4',
      },
      '/api/events': {
        polledAt: '2026-12-01T12:00:00.000Z',
        pollIntervalSeconds: 15,
        latencySeconds: 15,
        realtime: false,
        window: { start: '2026-12-01T11:55:00.000Z', end: '2026-12-01T12:00:00.000Z', minutes: 5 },
        items: [],
        failedChannels: [],
      },
    };
    return json(route, documents[path] ?? {});
  });

  await page.route('**/api/session', (route) =>
    json(route, {
      user: { name: 'admin' },
      csrfToken: 'mock-csrf',
      expiresAt: '2026-12-02T12:00:00.000Z',
    }),
  );
  await page.route('**/api/system/throughput', (route) =>
    json(route, { networkRxBytesPerSecond: 12_500_000, sampledAt: new Date().toISOString() }),
  );
}

test.describe('mobile layout at 390 px', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('navigation, grid, and controls fit a phone viewport', async ({ page }) => {
    await installMocks(page);
    await page.goto('/');

    await expect(page.getByRole('link', { name: 'Events' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Live' })).toBeVisible();

    // The Live page itself fits a phone width, and the first tile sits near the
    // fold instead of under a tall stack of header and health rows.
    const liveTile = page.locator('.video-tile').first();
    await expect(liveTile).toBeVisible();
    const liveOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(liveOverflow).toBeLessThanOrEqual(1);
    const tileBox = await liveTile.boundingBox();
    if (!tileBox) throw new Error('live tile is not visible');
    expect(tileBox.y).toBeLessThan(520);

    const columns = await page.locator('.live-grid').evaluate((element) => {
      const value = getComputedStyle(element).gridTemplateColumns;
      return value.trim().split(/\s+/).length;
    });
    expect(columns).toBe(2);

    // A single-tile layout stays one column on a phone.
    await page.getByRole('button', { name: '1×1' }).click();
    await expect
      .poll(() =>
        page.locator('.live-grid').evaluate((element) => {
          const value = getComputedStyle(element).gridTemplateColumns;
          return value.trim().split(/\s+/).length;
        }),
      )
      .toBe(1);

    const navHeight = await page
      .getByRole('link', { name: 'Playback' })
      .evaluate((element) => element.getBoundingClientRect().height);
    expect(navHeight).toBeGreaterThanOrEqual(40);

    await page.getByRole('link', { name: 'Events' }).click();
    await expect(page.getByRole('heading', { name: 'Events' })).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test('stays expanded when a desktop collapse was stored', async ({ page }) => {
    await installMocks(page);
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem('nvr.sidebar.collapsed', 'true');
      } catch {
        // A blocked storage API leaves the rail expanded.
      }
    });

    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Playback' })).toBeVisible();
    await expect(page.locator('.sidebar-product')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Expand sidebar', includeHidden: true }),
    ).toBeHidden();

    // The collapsed rail padding must not squeeze the brand on a phone.
    expect(
      await page
        .locator('.sidebar-brand')
        .evaluate((element) => getComputedStyle(element).paddingLeft),
    ).toBe('4.8px');

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
});
