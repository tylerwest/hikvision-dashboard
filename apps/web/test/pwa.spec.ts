import { expect, test } from '@playwright/test';

/**
 * The service worker is registered only in production, but the files themselves
 * are served by the dev server too. Registering it explicitly lets this suite
 * prove the shell works offline without changing how the app boots.
 */
test.use({ serviceWorkers: 'allow' });

test.describe('PWA shell', () => {
  // The branded Chrome/Edge projects run the same Chromium engine. Offline
  // service-worker navigation is only reliable in the default project, so run
  // these checks once instead of duplicating them across channels.
  test.beforeEach(() => {
    test.skip(
      test.info().project.name !== 'chromium',
      'PWA checks run once on the default Chromium project',
    );
  });

  test('serves an installable manifest and never caches API responses', async ({ request }) => {
    const manifestResponse = await request.get('/manifest.webmanifest');
    expect(manifestResponse.status()).toBe(200);
    const manifest = (await manifestResponse.json()) as {
      name: string;
      start_url: string;
      display: string;
      icons: Array<{ sizes: string }>;
    };
    expect(manifest.name).toBeTruthy();
    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.map((icon) => icon.sizes)).toEqual(
      expect.arrayContaining(['192x192', '512x512']),
    );

    const swResponse = await request.get('/sw.js');
    expect(swResponse.status()).toBe(200);
    const worker = await swResponse.text();
    expect(worker).toContain("url.pathname.startsWith('/api/')");
    expect(worker).toContain("url.pathname.startsWith('/ws/')");
    expect(worker).toContain('cache.addAll(SHELL)');
  });

  test('loads the offline shell after the network is gone', async ({ page, context }) => {
    await page.goto('/login');
    const registered = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      return Boolean(registration.active ?? registration.waiting ?? registration.installing);
    });
    expect(registered).toBe(true);

    // A navigation is controlled only after the worker claims the page.
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
      .toBe(true);

    await context.setOffline(true);
    await page.goto('/offline');
    await expect(page.getByRole('heading', { name: 'Dashboard offline' })).toBeVisible();
    await expect(page.getByText('API responses are deliberately never cached')).toBeVisible();

    const apiBlocked = await page.evaluate(async () => {
      try {
        await fetch('/api/health', { cache: 'no-store' });
        return false;
      } catch {
        return true;
      }
    });
    expect(apiBlocked).toBe(true);

    await context.setOffline(false);
  });

  test('keeps the offline shell after signing out', async ({ page, context }) => {
    await page.goto('/login');
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
    });
    // A controlled navigation populates the shell cache while signed in.
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
      .toBe(true);

    // Signing out clears the session cookie, exactly as the logout page does.
    await context.clearCookies();

    await context.setOffline(true);
    await page.goto('/offline');
    await expect(page.getByRole('heading', { name: 'Dashboard offline' })).toBeVisible();

    await context.setOffline(false);
  });
});
