import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const CAPTURE = process.env.CAPTURE_WALKTHROUGH === '1';
const outDir = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-23');

/**
 * Captures the IANA time-zone editor from the live container:
 *
 *   $env:CAPTURE_WALKTHROUGH='1'
 *   $env:PLAYWRIGHT_EXTERNAL_SERVER='1'
 *   $env:API_ORIGIN='http://127.0.0.1:3001'
 *   $env:WEB_URL='http://127.0.0.1:3001'
 *   pnpm --filter web exec playwright test -c playwright.walkthrough.config.ts scripts/walkthroughs/walkthrough-time-zone.spec.ts
 */
test.describe('Time zone walkthrough capture', () => {
  test.skip(!CAPTURE, 'Set CAPTURE_WALKTHROUGH=1 to capture the walkthrough');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Walkthrough capture uses Chromium');
  test.setTimeout(120_000);

  test('captures the IANA time-zone list, the device zone, and the DNS state', async ({ page }) => {
    await mkdir(outDir, { recursive: true });
    const shots: string[] = [];
    const shoot = async (name: string) => {
      await page.screenshot({ path: path.join(outDir, name), fullPage: true });
      shots.push(name);
    };

    await page.setViewportSize({ width: 1440, height: 1000 });

    const response = await page.request.get('/api/system/timezones');
    expect(response.ok()).toBe(true);
    const zones = (await response.json()) as Array<{ id: string; label: string; token: string }>;
    expect(zones.length).toBeGreaterThan(300);
    expect(zones.find((zone) => zone.id === 'America/Edmonton')).toMatchObject({
      label: 'America/Edmonton',
      token: 'CST+6:00:00',
    });

    await page.goto('/system/time');
    await expect(page.getByRole('heading', { name: 'Time zone', exact: true })).toBeVisible();
    await expect(page.getByText('Device reports')).toBeVisible();
    await shoot('time-page.png');

    await page.getByLabel('Time zone').selectOption('America/Edmonton');
    await expect(page.getByLabel('Time zone')).toHaveValue('America/Edmonton');
    await page.waitForTimeout(500);
    await shoot('selected-zone.png');

    const networkResponse = await page.request.get('/api/system/network');
    expect(networkResponse.ok()).toBe(true);
    const network = (await networkResponse.json()) as {
      primaryDns: string | null;
      secondaryDns: string | null;
    };
    expect(network.primaryDns).not.toBeUndefined();

    await page.goto('/system/network');
    await expect(page.getByRole('heading', { name: 'Network', level: 1 })).toBeVisible();
    await expect(page.getByText('Primary DNS')).toBeVisible();
    await expect(page.getByText('Secondary DNS')).toBeVisible();
    const noDns =
      (!network.primaryDns || network.primaryDns === '0.0.0.0') &&
      (!network.secondaryDns || network.secondaryDns === '0.0.0.0');
    await expect(page.getByTestId('dns-missing')).toHaveCount(noDns ? 1 : 0);
    if (noDns) {
      await expect(page.getByTestId('dns-missing')).toBeVisible();
    } else {
      await expect(page.getByText(network.primaryDns!)).toBeVisible();
    }
    await shoot('network-page.png');

    await writeFile(
      path.join(outDir, 'capture.json'),
      `${JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          webUrl: process.env.WEB_URL,
          image: process.env.WALKTHROUGH_IMAGE ?? 'hikvision-dashboard:walkthrough',
          zoneCount: zones.length,
          deviceZone: 'CST+6:00:00',
          primaryDns: network.primaryDns,
          secondaryDns: network.secondaryDns,
          files: shots,
        },
        null,
        2,
      )}\n`,
    );
  });
});
