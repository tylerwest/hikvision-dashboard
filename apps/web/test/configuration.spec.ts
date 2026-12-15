import { expect, test, type Locator, type Page } from '@playwright/test';

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';

const CONFIG_DOC = {
  config: {
    version: 1,
    nvr: {
      host: '192.0.2.10',
      user: 'admin',
      httpPort: 80,
      rtspPort: 554,
      hasPassword: true,
    },
    thumbnails: { retentionDays: 1 },
    bandwidth: { maxMbPerSecond: 18, backgroundPercent: 70 },
    updatedAt: '2026-12-04T12:00:00.000Z',
  },
  deployment: {
    configPath: '/data/config.json',
    apiPort: 3000,
    go2rtcUrl: 'http://127.0.0.1:1984',
    exportDir: '/data/exports',
    auditLogPath: '/data/audit.jsonl',
    nodeEnv: 'production',
  },
};

async function mockThroughput(page: Page) {
  await page.route('**/api/system/throughput', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        networkRxBytesPerSecond: null,
        sampledAt: new Date().toISOString(),
      }),
    }),
  );
}

/**
 * The Configuration pane is a signed-in surface. Mock the API so this runs
 * without a device; the live container pass verifies the real save.
 */
test.describe('system configuration', () => {
  test('shows the stored settings and saves an edit', async ({ page, context }) => {
    let savedBody: Record<string, unknown> | null = null;

    await context.addCookies([{ name: 'sid', value: 'test-session', url: WEB_URL }]);
    await mockThroughput(page);

    await page.route('**/api/setup', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"required":false}',
      });
    });
    await page.route('**/api/session', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { name: 'admin' },
          csrfToken: 'test-csrf',
          expiresAt: '2026-12-05T12:00:00.000Z',
        }),
      });
    });
    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          degraded: false,
          checkedAt: '2026-12-04T12:00:00.000Z',
          accountLock: null,
          device: null,
          clock: null,
          storage: null,
          channels: [],
          media: { reachable: true, checkedAt: '2026-12-04T12:00:00.000Z' },
          warnings: [],
        }),
      });
    });
    await page.route('**/api/config/test', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"ok":true}',
      });
    });
    await page.route('**/api/config', async (route) => {
      if (route.request().method() === 'PUT') {
        savedBody = route.request().postDataJSON() as Record<string, unknown>;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"restarting":true}',
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(CONFIG_DOC),
      });
    });

    await page.goto('/system/configuration');
    await expect(page.getByRole('heading', { name: 'Configuration' })).toBeVisible();
    await expect(page.getByLabel('NTP server')).toHaveCount(0);
    await expect(page.getByLabel('NTP port')).toHaveCount(0);
    await expect(page.getByLabel('NVR address')).toHaveValue('192.0.2.10');
    await expect(page.getByPlaceholder('Leave blank to keep the saved password')).toHaveValue('');
    await expect(page.getByText('/data/config.json')).toBeVisible();

    await page.getByLabel('NVR address').fill('198.51.100.7');
    await page.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByText('Connection succeeded.')).toBeVisible();

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page).toHaveURL(/\/login/);

    expect(savedBody).toMatchObject({
      host: '198.51.100.7',
      user: 'admin',
      password: '',
      httpPort: 80,
      rtspPort: 554,
    });
  });

  test('warns before saving a shorter preview retention', async ({ page, context }) => {
    let saved: Record<string, unknown> | null = null;
    await context.addCookies([{ name: 'sid', value: 'test-session', url: WEB_URL }]);
    await mockThroughput(page);

    await page.route('**/api/setup', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"required":false}' }),
    );
    await page.route('**/api/session', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { name: 'admin' },
          csrfToken: 'test-csrf',
          expiresAt: '2026-12-05T12:00:00.000Z',
        }),
      }),
    );
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          degraded: false,
          checkedAt: '2026-12-04T12:00:00.000Z',
          accountLock: null,
          device: null,
          clock: null,
          storage: null,
          channels: [],
          media: { reachable: true, checkedAt: '2026-12-04T12:00:00.000Z' },
          warnings: [],
        }),
      }),
    );
    await page.route('**/api/config/thumbnails', (route) => {
      saved = route.request().postDataJSON() as Record<string, unknown>;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ retentionDays: 3 }),
      });
    });
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(CONFIG_DOC),
      }),
    );

    await page.goto('/system/configuration');
    await expect(page.getByLabel('Retention days')).toHaveValue('1');

    await page.getByRole('button', { name: 'One day more' }).click();
    await page.getByRole('button', { name: 'One day more' }).click();
    await expect(page.getByLabel('Retention days')).toHaveValue('3');

    await page.getByRole('button', { name: 'Save retention' }).click();
    await expect(page.getByRole('alertdialog')).toContainText(
      'Saving deletes previews older than 3 days from the disk.',
    );
    expect(saved).toBeNull();

    await page.getByRole('button', { name: 'Delete old previews and save' }).click();
    await expect(page.getByText('Saved. Previews older than 3 days are deleted.')).toBeVisible();
    expect(saved).toEqual({ retentionDays: 3 });
  });

  test('saves bandwidth limits for preview downloads', async ({ page, context }) => {
    let saved: Record<string, unknown> | null = null;
    let storedBandwidth = { maxMbPerSecond: 18, backgroundPercent: 70 };
    await context.addCookies([{ name: 'sid', value: 'test-session', url: WEB_URL }]);
    await mockThroughput(page);

    await page.route('**/api/setup', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"required":false}' }),
    );
    await page.route('**/api/session', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { name: 'admin' },
          csrfToken: 'test-csrf',
          expiresAt: '2026-12-05T12:00:00.000Z',
        }),
      }),
    );
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          degraded: false,
          checkedAt: '2026-12-04T12:00:00.000Z',
          accountLock: null,
          device: null,
          clock: null,
          storage: null,
          channels: [],
          media: { reachable: true, checkedAt: '2026-12-04T12:00:00.000Z' },
          warnings: [],
        }),
      }),
    );
    await page.route('**/api/config/bandwidth', (route) => {
      saved = route.request().postDataJSON() as Record<string, unknown>;
      storedBandwidth = saved as { maxMbPerSecond: number; backgroundPercent: number };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(storedBandwidth),
      });
    });
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...CONFIG_DOC,
          config: { ...CONFIG_DOC.config, bandwidth: storedBandwidth },
        }),
      }),
    );

    await page.goto('/system/configuration');
    await expect(page.getByRole('heading', { name: 'Bandwidth' })).toBeVisible();
    await expect(page.getByLabel('Total from NVR')).toHaveValue('18');
    await expect(page.getByLabel('Background previews')).toHaveValue('70');
    await expect(page.getByText('Previews use up to 12.6 MB/s.')).toBeVisible();

    await page.getByLabel('Total from NVR').fill('0');
    await expect(
      page.getByText(
        'Enter a total between 1 and 100 MB/s in half steps and previews between 1% and 100%.',
      ),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save bandwidth' })).toBeDisabled();
    await expect(page.getByText(/Previews use up to/)).toHaveCount(0);
    expect(saved).toBeNull();

    await page.getByLabel('Total from NVR').fill('25.3');
    await expect(page.getByRole('button', { name: 'Save bandwidth' })).toBeDisabled();
    await expect(page.getByText(/Previews use up to/)).toHaveCount(0);
    expect(saved).toBeNull();

    await page.getByLabel('Total from NVR').fill('25');
    await page.getByLabel('Background previews').fill('40.5');
    await expect(page.getByRole('button', { name: 'Save bandwidth' })).toBeDisabled();
    await expect(page.getByText(/Previews use up to/)).toHaveCount(0);
    expect(saved).toBeNull();

    await page.getByLabel('Background previews').fill('40');
    await expect(page.getByText('Previews use up to 10.0 MB/s.')).toBeVisible();

    await page.getByRole('button', { name: 'Save bandwidth' }).click();
    await expect(page.getByText('Saved. Previews use up to 10.0 MB/s.')).toBeVisible();
    expect(saved).toEqual({ maxMbPerSecond: 25, backgroundPercent: 40 });
    await expect(page.getByLabel('Total from NVR')).toHaveValue('25');
    await expect(page.getByLabel('Background previews')).toHaveValue('40');
  });

  test('confirms before restarting the device', async ({ page, context }) => {
    let rebootCalls = 0;
    await context.addCookies([{ name: 'sid', value: 'test-session', url: WEB_URL }]);
    await mockThroughput(page);

    await page.route('**/api/setup', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"required":false}' }),
    );
    await page.route('**/api/session', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { name: 'admin' },
          csrfToken: 'test-csrf',
          expiresAt: '2026-12-05T12:00:00.000Z',
        }),
      }),
    );
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          degraded: false,
          checkedAt: '2026-12-04T12:00:00.000Z',
          accountLock: null,
          device: null,
          clock: null,
          storage: null,
          channels: [],
          media: { reachable: true, checkedAt: '2026-12-04T12:00:00.000Z' },
          warnings: [],
        }),
      }),
    );
    await page.route('**/api/system/reboot', (route) => {
      rebootCalls += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, rebooting: true, confirmed: true }),
      });
    });
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(CONFIG_DOC),
      }),
    );

    await page.goto('/system/configuration');
    await expect(page.getByRole('heading', { name: 'Device' })).toBeVisible();

    await page.getByRole('button', { name: 'Restart device', exact: true }).click();
    await expect(page.getByRole('alertdialog')).toContainText('Restart the device now?');
    expect(rebootCalls).toBe(0);

    await page.getByRole('button', { name: 'Restart device now' }).click();
    await expect(page.getByText('Device is restarting.')).toBeVisible();
    expect(rebootCalls).toBe(1);
  });

  test('waits for the device to come back after an unconfirmed restart', async ({
    page,
    context,
  }) => {
    let rebooted = false;
    await context.addCookies([{ name: 'sid', value: 'test-session', url: WEB_URL }]);
    await mockThroughput(page);

    await page.route('**/api/setup', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"required":false}' }),
    );
    await page.route('**/api/session', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { name: 'admin' },
          csrfToken: 'test-csrf',
          expiresAt: '2026-12-05T12:00:00.000Z',
        }),
      }),
    );
    await page.route('**/api/health', (route) => {
      const device = rebooted
        ? { model: 'TEST-NVR-MODEL', firmware: 'TEST-FIRMWARE', deviceType: 'IPC' }
        : null;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          degraded: !rebooted,
          checkedAt: '2026-12-04T12:00:00.000Z',
          accountLock: null,
          device,
          clock: null,
          storage: null,
          channels: [],
          media: { reachable: rebooted, checkedAt: '2026-12-04T12:00:00.000Z' },
          warnings: [],
        }),
      });
    });
    await page.route('**/api/system/reboot', (route) => {
      rebooted = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          rebooting: true,
          confirmed: false,
          connectionDropped: true,
        }),
      });
    });
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(CONFIG_DOC),
      }),
    );

    await page.goto('/system/configuration');
    await page.getByRole('button', { name: 'Restart device', exact: true }).click();
    await page.getByRole('button', { name: 'Restart device now' }).click();

    await expect(
      page.getByText('Restart requested — waiting for the device to come back.'),
    ).toBeVisible();
    // The panel polls health every 5 s; the device answers on the next poll.
    await expect(page.getByText('Device is back.')).toBeVisible({ timeout: 20_000 });
  });

  test('reboot confirmation focuses confirm, Escape cancels, focus returns', async ({
    page,
    context,
  }) => {
    let rebootCalls = 0;
    await context.addCookies([{ name: 'sid', value: 'test-session', url: WEB_URL }]);
    await mockThroughput(page);

    await page.route('**/api/setup', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"required":false}' }),
    );
    await page.route('**/api/session', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { name: 'admin' },
          csrfToken: 'test-csrf',
          expiresAt: '2026-12-05T12:00:00.000Z',
        }),
      }),
    );
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          degraded: false,
          checkedAt: '2026-12-04T12:00:00.000Z',
          accountLock: null,
          device: null,
          clock: null,
          storage: null,
          channels: [],
          media: { reachable: true, checkedAt: '2026-12-04T12:00:00.000Z' },
          warnings: [],
        }),
      }),
    );
    await page.route('**/api/system/reboot', (route) => {
      rebootCalls += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, rebooting: true, confirmed: true }),
      });
    });
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(CONFIG_DOC),
      }),
    );

    await page.goto('/system/configuration');
    const trigger = page.getByRole('button', { name: 'Restart device', exact: true });
    await trigger.click();

    const confirm = page.getByRole('button', { name: 'Restart device now' });
    await expect(confirm).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(rebootCalls).toBe(0);
  });

  test('presents device restart as a warning and stacks settings on narrow screens', async ({
    page,
    context,
  }) => {
    await context.addCookies([{ name: 'sid', value: 'test-session', url: WEB_URL }]);
    await mockThroughput(page);

    await page.route('**/api/setup', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"required":false}' }),
    );
    await page.route('**/api/session', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { name: 'admin' },
          csrfToken: 'test-csrf',
          expiresAt: '2026-12-05T12:00:00.000Z',
        }),
      }),
    );
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          degraded: false,
          checkedAt: '2026-12-04T12:00:00.000Z',
          accountLock: null,
          device: null,
          clock: null,
          storage: null,
          channels: [],
          media: { reachable: true, checkedAt: '2026-12-04T12:00:00.000Z' },
          warnings: [],
        }),
      }),
    );
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(CONFIG_DOC),
      }),
    );

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/system/configuration');
    await expect(page.getByRole('heading', { name: 'Device' })).toBeVisible();

    const devicePanel = page.locator('section.config-device');
    const normalPanel = page.locator('section[aria-labelledby="previews-settings"]');
    const borderColor = (locator: Locator) =>
      locator.evaluate((element) => getComputedStyle(element).borderTopColor);

    await expect(devicePanel).toHaveClass(/danger-panel/);
    expect(await borderColor(devicePanel)).not.toBe(await borderColor(normalPanel));

    const trigger = page.getByRole('button', { name: 'Restart device', exact: true });
    await expect(trigger).toHaveClass(/danger/);
    await expect(trigger).not.toHaveClass(/primary/);
    await expect(page.getByText('Power actions for the NVR.')).toBeVisible();
    await expect(
      page.getByText(
        'Restarting stops recording, live view, and playback until the device is back.',
      ),
    ).toBeVisible();

    const stack = page.locator('.config-stack');
    const columnCount = () =>
      stack.evaluate(
        (element) => getComputedStyle(element).gridTemplateColumns.split(/\s+/).length,
      );
    expect(await columnCount()).toBe(2);

    await page.setViewportSize({ width: 1024, height: 900 });
    await expect.poll(columnCount).toBe(1);

    await trigger.click();
    const confirm = page.getByRole('button', { name: 'Restart device now' });
    await expect(confirm).toHaveClass(/danger/);
    await expect(confirm).not.toHaveClass(/primary/);
  });
});
