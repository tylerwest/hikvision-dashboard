import { expect, request as playwrightRequest, test } from '@playwright/test';

/**
 * The proxy resolves two per-request values and guards the dashboard: the
 * media origin in the CSP and the anonymous redirect. Both are deployment
 * behaviour that a unit-free browser test caught nothing of before.
 */
test.describe('request proxy', () => {
  test('serves the login page anonymously and keeps the CSP media origin on the request host', async ({
    request,
  }) => {
    const response = await request.get('/login', {
      headers: { 'x-forwarded-host': '192.0.2.10:3001' },
    });

    expect(response.status()).toBe(200);
    const csp = response.headers()['content-security-policy'] ?? '';
    // A developer .env may pin GO2RTC_PUBLIC_URL; otherwise the proxy derives
    // the media origin from the browser-facing host, which is what a container
    // deployment relies on. Against an external container, the loaded .env does
    // not describe that container's configuration, so use the derived origin.
    const configured =
      process.env.PLAYWRIGHT_EXTERNAL_SERVER === '1' ? undefined : process.env.GO2RTC_PUBLIC_URL;
    const mediaOrigin = configured ? new URL(configured).origin : 'http://192.0.2.10:1984';
    expect(csp).toContain(mediaOrigin);
    expect(csp).toContain(`connect-src 'self' ${mediaOrigin}`);
    expect(csp).toContain(`media-src 'self' blob: ${mediaOrigin}`);
  });

  test('redirects an anonymous dashboard and shell page request to the login page', async () => {
    const anonymous = await playwrightRequest.newContext({
      baseURL: test.info().project.use.baseURL,
      storageState: { cookies: [], origins: [] },
    });

    const dashboard = await anonymous.get('/', { maxRedirects: 0 });
    expect(dashboard.status()).toBeGreaterThanOrEqual(300);
    expect(dashboard.status()).toBeLessThan(400);
    expect(dashboard.headers()['location']).toContain('/login?next=%2F');

    const playback = await anonymous.get('/playback?day=2026-12-02', { maxRedirects: 0 });
    expect(playback.headers()['location']).toContain('/login?next=%2Fplayback%3Fday%3D2026-12-02');

    await anonymous.dispose();
  });
});
