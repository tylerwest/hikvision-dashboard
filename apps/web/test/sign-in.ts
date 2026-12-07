import { expect, type Page } from '@playwright/test';

/**
 * Sign in through the login form. Every successful call authenticates against
 * the NVR, which locks its account after repeated attempts, so this helper
 * retries at most once and only after honoring `Retry-After`. It never loops.
 */
export async function signIn(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const responsePromise = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/session') && response.request().method() === 'POST',
    );
    await page.getByLabel('Username').fill(process.env.NVR_USER as string);
    await page.getByLabel('Password').fill(process.env.NVR_PASS as string);
    await page.getByRole('button', { name: 'Sign in' }).click();
    const response = await responsePromise;

    if (response.ok()) break;

    if (response.status() === 429 && attempt === 0) {
      const retryAfter = Number(response.headers()['retry-after'] ?? '60');
      await page.waitForTimeout((Math.min(retryAfter, 65) + 1) * 1_000);
      continue;
    }

    throw new Error(
      `Login failed with HTTP ${response.status()}. Every login is a real device ` +
        'authentication; raise LOGIN_IP_LIMIT for the test API or check the login budget ' +
        'in apps/web/README.md instead of retrying in a loop.',
    );
  }

  await page.waitForURL((url) => url.pathname === '/' && url.search === '');
  await expect(page.getByRole('heading', { name: 'Live', exact: true })).toBeVisible();
}
