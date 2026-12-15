import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { healthDocument } from './fixtures/health';

const webVersion = (
  JSON.parse(
    readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '../package.json'),
      'utf8',
    ),
  ) as { version: string }
).version;

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const WEB_HOST = new URL(WEB_URL).hostname;

const HEALTH_DOC = healthDocument();

const INFO_DOC = {
  deviceName: 'Network Video Recorder',
  model: 'TEST-NVR-MODEL',
  firmware: 'TEST-FIRMWARE',
  firmwareReleasedDate: 'build YYYYMMDD',
  encoder: 'TEST-ENCODER',
  encoderReleasedDate: 'build TEST-ENCODER-DATE',
  deviceType: 'IPC',
  serialNumber: 'TEST-SERIAL-0000',
  macAddress: '02:00:00:00:00:00',
  address: '192.0.2.10',
  uptimeSeconds: 11_319_632,
  cpu: { description: 'ARMv7 Processor rev 1 (v7l)', utilization: 3 },
  memory: { description: 'DDR Memory', usageMb: 158.554688, availableMb: 11.324219 },
};

const TIME_DOC = {
  timeMode: 'NTP',
  localTime: '1970-05-12T00:23:18-07:00',
  timeZone: 'CST+7:00:00',
  serverTime: '2026-12-01T12:00:00.000Z',
  skewSeconds: -1_795_812_000,
  ok: false,
  ntpServers: [],
  ntpConfigured: false,
  recommendedNtp: { hostName: 'pool.ntp.org', portNo: 123 },
};

const NETWORK_DOC = {
  ipAddress: '192.0.2.10',
  subnetMask: '255.255.255.0',
  gateway: '192.0.2.254',
  primaryDns: '192.0.2.53',
  secondaryDns: '0.0.0.0',
  addressingType: 'dynamic',
  macAddress: '02:00:00:00:00:00',
  upnpEnabled: true,
};

const STORAGE_DOC = {
  hdd: [
    {
      id: 1,
      name: 'hdda',
      status: 'ok',
      type: 'SATA',
      capacityMb: 953869,
      freeMb: 0,
      property: 'RW',
      smart: {
        temperatureC: 37,
        powerOnDays: 890,
        selfEvaluation: 'ok',
        overallEvaluation: 'functional',
        selfTestStatus: 'not_tested',
      },
    },
  ],
  workMode: 'quota',
  rolling: true,
  capacityMb: 953869,
  freeMb: 0,
  usedMb: 953869,
  freeKnown: false,
  ok: true,
};

const USERS_DOC = [{ id: 1, userName: 'admin', userLevel: 'Administrator', inherent: true }];

const TASKS_DOC = {
  name: 'Timeline previews',
  state: 'paused',
  active: null,
  queue: [{ channel: 1, segmentStart: '2026-12-09T09:00:00Z', segmentEnd: '2026-12-09T09:30:00Z' }],
  queueCount: 1,
  lastPass: {
    channel: 1,
    segmentStart: '2026-12-09T08:00:00Z',
    segmentEnd: '2026-12-09T08:30:00Z',
    frames: 180,
    complete: true,
    outcome: 'complete',
    reason: null,
    endedAt: '2026-12-09T11:30:00Z',
    durationMs: 60_000,
    bytesRead: 1_048_576,
  },
  diagnosis: { stalled: false, reason: null, detail: null },
  held: false,
  retentionDays: 5,
  storageBytes: 2 * 1024 * 1024,
  cachedBytes: 512 * 1024,
  intervalSeconds: 10,
  updatedAt: '2026-12-09T12:00:00Z',
};

const WARNINGS_DOC = {
  warnings: [
    {
      id: 'ntp',
      severity: 'warn',
      message: 'The device is in NTP mode but no NTP server is configured.',
      href: '/system/time',
    },
    {
      id: 'upnp',
      severity: 'warn',
      message: 'UPnP is enabled. Disable it unless the device must map its own ports.',
      href: '/system/network',
    },
    { id: 'offline', severity: 'info', message: '2 channels offline.', href: '/channels' },
  ],
  incomplete: false,
  unavailable: [] as string[],
};

const TIMEZONES_DOC = [
  {
    id: 'America/Edmonton',
    group: 'North America',
    label: 'America/Edmonton',
    token: 'CST+6:00:00',
  },
  { id: 'UTC', group: 'UTC', label: 'UTC', token: 'UTC+0:00:00' },
];

const CHANNELS_DOC = [
  {
    id: 1,
    name: 'Front Door',
    online: true,
    sourceIp: '192.0.2.6',
    streams: { main: 'ch1_main', sub: 'ch1_sub' },
    streamParams: {
      main: { codec: 'H.264', width: 2560, height: 1440, bitrateKbps: 4096, frameRate: null },
      sub: { codec: 'H.264', width: 640, height: 480, bitrateKbps: 512, frameRate: null },
    },
    snapshotUrl: '/api/channels/1/snapshot',
  },
  {
    id: 2,
    name: 'Back Door',
    online: true,
    sourceIp: '192.0.2.3',
    streams: { main: 'ch2_main', sub: 'ch2_sub' },
    streamParams: {
      main: { codec: 'H.264', width: 2560, height: 1440, bitrateKbps: 4096, frameRate: null },
      sub: { codec: 'H.264', width: 640, height: 480, bitrateKbps: 512, frameRate: null },
    },
    snapshotUrl: '/api/channels/2/snapshot',
  },
  {
    id: 3,
    name: 'Camera 3',
    online: false,
    sourceIp: '192.0.2.4',
    streams: { main: null, sub: null },
    streamParams: { main: null, sub: null },
    snapshotUrl: '/api/channels/3/snapshot',
  },
  {
    id: 4,
    name: 'Camera 4',
    online: false,
    sourceIp: '192.0.2.5',
    streams: { main: null, sub: null },
    streamParams: { main: null, sub: null },
    snapshotUrl: '/api/channels/4/snapshot',
  },
];

async function installSystemMocks(page: Page) {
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
        expiresAt: '2026-12-02T12:00:00.000Z',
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
      body: JSON.stringify({
        publicBase: WEB_URL,
        whepPath: '/media/webrtc',
        msePath: '/media/stream.mp4',
      }),
    }),
  );
  await page.route('**/api/system/info', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(INFO_DOC),
    }),
  );
  await page.route('**/api/system/time', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(TIME_DOC),
    }),
  );
  await page.route('**/api/system/timezones', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(TIMEZONES_DOC),
    }),
  );
  await page.route('**/api/system/network', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(NETWORK_DOC),
    }),
  );
  await page.route('**/api/system/storage', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(STORAGE_DOC),
    }),
  );
  await page.route('**/api/system/users', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(USERS_DOC),
    }),
  );
  await page.route('**/api/warnings', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(WARNINGS_DOC),
    }),
  );
  await page.route('**/api/scheduled-tasks', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(TASKS_DOC),
    }),
  );
}

test.describe('Read-only system pages (mocked device)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Mocked system checks run on Chromium',
  );

  test('renders system, time, network, storage, channels, and users for an admin', async ({
    page,
  }) => {
    await installSystemMocks(page);

    await page.goto('/system');
    await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeVisible();
    await expect(page.locator('footer')).toContainText(`Hikvision Dashboard ${webVersion}`);
    await expect(page.locator('.freshness').first()).toContainText('Checked');
    await expect(page.getByText('TEST-NVR-MODEL').first()).toBeVisible();
    await expect(page.getByText('TEST-FIRMWARE').first()).toBeVisible();
    await expect(page.getByText('TEST-SERIAL-0000')).toBeVisible();
    await expect(page.getByText('02:00:00:00:00:00')).toBeVisible();
    await expect(page.getByText('3%')).toBeVisible();
    await expect(page.getByText('131d 0h').first()).toBeVisible();
    await expect(page.locator('footer').getByText('12.5 MB/s')).toBeVisible();
    await expect(page.locator('.warning-item')).toHaveCount(3);
    await expect(page.getByText('UPnP is enabled.')).toBeVisible();
    await expect(page.getByText('2 channels offline.')).toBeVisible();
    await expect(page.getByText('no NTP server is configured')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'System pages' })).toHaveCount(0);

    await page.getByRole('link', { name: 'Time', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Time', level: 1 })).toBeVisible();
    await expect(page.locator('.freshness').first()).toContainText('Checked');
    await expect(page.getByText('1970-05-12 00:23:18 (UTC-07:00)')).toBeVisible();
    await expect(page.getByText('NTP', { exact: true })).toBeVisible();
    await expect(page.getByText('CST+7:00:00').first()).toBeVisible();
    await expect(page.getByText('Not configured')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'NTP server' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Time zone' })).toBeVisible();
    await expect(page.locator('.warning-item')).toHaveCount(3);

    await page.goto('/system/network');
    await expect(page.getByRole('heading', { name: 'Network', level: 1 })).toBeVisible();
    await expect(page.locator('.freshness').first()).toContainText('Checked');
    await expect(page.getByText('192.0.2.10')).toBeVisible();
    await expect(page.getByText('255.255.255.0')).toBeVisible();
    await expect(page.getByText('192.0.2.254')).toBeVisible();
    await expect(page.getByText('192.0.2.53')).toBeVisible();
    await expect(page.getByText('Not configured')).toBeVisible();
    await expect(page.getByTestId('dns-missing')).toHaveCount(0);
    await expect(page.getByText('02:00:00:00:00:00')).toBeVisible();
    await expect(page.getByText('Enabled', { exact: true })).toBeVisible();
    await expect(page.locator('.warning-callout')).toContainText('UPnP is enabled.');
    await expect(page.getByRole('heading', { name: 'HTTPS' })).toHaveCount(0);

    await page.goto('/system/storage');
    await expect(page.getByRole('heading', { name: 'Storage', level: 1 })).toBeVisible();
    await expect(page.locator('.freshness').first()).toContainText('Checked');
    await expect(page.getByText('953,869 MB (931.5 GB)').first()).toBeVisible();
    await expect(
      page.getByText('Old recordings are overwritten automatically when the disk fills'),
    ).toBeVisible();
    await expect(page.getByText('Healthy', { exact: true })).toBeVisible();
    await expect(
      page.getByText('functional · 37 °C · 890 days on · self-test not tested'),
    ).toBeVisible();
    await expect(page.getByText('quota')).toBeVisible();
    await expect(page.getByRole('cell', { name: 'hdda' })).toBeVisible();

    await page.goto('/channels');
    await expect(page.getByRole('heading', { name: 'Channels', level: 1 })).toBeVisible();
    await expect(page.locator('.freshness').first()).toContainText('Checked');
    await expect(page.locator('.channel-card')).toHaveCount(4);
    await expect(page.getByText('H.264 2560×1440 · 4096 kbps')).toHaveCount(2);
    await expect(page.getByText('192.0.2.6')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open snapshot' })).toHaveCount(2);
    await expect(page.locator('.channel-card-offline')).toHaveCount(2);

    await page.goto('/system/users');
    await expect(page.getByRole('heading', { name: 'Users', level: 1 })).toBeVisible();
    await expect(page.locator('.freshness').first()).toContainText('Checked');
    await expect(page.getByRole('cell', { name: 'admin', exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Administrator', exact: true })).toBeVisible();

    // Read-only pages stay clean of write controls.
    for (const route of ['/system', '/system/storage', '/system/users']) {
      await page.goto(route);
      await expect(page.locator('form')).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: /save|apply|edit|delete|disable upnp|reboot/i }),
      ).toHaveCount(0);
    }

    await page.goto('/system/time');
    await expect(page.getByRole('heading', { name: 'Set device clock' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Fix 1970 clock now' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save time zone' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save NTP server' })).toBeVisible();

    await page.goto('/channels');
    await expect(page.getByRole('button', { name: 'Edit channel' })).toHaveCount(4);
  });

  test('uses the same buttons on online and offline channel cards', async ({ page }) => {
    await installSystemMocks(page);
    await page.goto('/channels');

    const cards = page.locator('.channel-card');
    await expect(cards).toHaveCount(4);

    const onlineCard = cards.filter({ hasText: 'Front Door' });
    const offlineCard = cards.filter({ hasText: 'Camera 3' });

    const snapshot = onlineCard.getByRole('link', { name: 'Open snapshot' });
    await expect(snapshot).toHaveAttribute('target', '_blank');
    await expect(snapshot).toHaveAttribute('rel', 'noreferrer');

    await expect(offlineCard.getByRole('button', { name: 'Open snapshot' })).toBeDisabled();
    await expect(offlineCard.getByRole('button', { name: 'Edit channel' })).toBeDisabled();
    await expect(offlineCard.getByRole('button', { name: 'Open live view' })).toBeDisabled();
    await expect
      .poll(() =>
        offlineCard
          .getByRole('button', { name: 'Edit channel' })
          .evaluate((element) => getComputedStyle(element).cursor),
      )
      .toBe('not-allowed');
    await expect(page.getByText('Offline channels have no snapshot.')).toHaveCount(0);
  });

  test('shows the background preview task under System', async ({ page }) => {
    await installSystemMocks(page);
    await page.goto('/system');

    await page.getByRole('link', { name: 'Tasks', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Scheduled tasks', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Timeline previews' })).toBeVisible();
    await expect(page.getByText('Paused for recording')).toBeVisible();
    await expect(
      page.getByText('Another recording task is running; previews resume after it.'),
    ).toBeVisible();
    await expect(page.getByText('1 segment', { exact: true })).toBeVisible();
    await expect(page.getByText('2 MB', { exact: true })).toBeVisible();
    await expect(page.getByText('Kept for 5 days')).toBeVisible();
    const previews = page.locator('.stat-card').filter({ hasText: 'Stored previews' });
    await expect(previews).toContainText('2 MB');
    await expect(previews).toContainText('Kept for 5 days');
    const cached = page.locator('.stat-card').filter({ hasText: 'Cached segments' });
    await expect(cached).toContainText('512 KB');
    await expect(cached).toContainText('Ready for instant playback');
    await expect(page.getByText('Complete')).toBeVisible();
    await expect(page.locator('.plain-list li')).toHaveText(
      /CH 1 · Wed, Dec 9 09:00:00–09:30:00 · 30 min/,
    );
  });

  test('shows only top-level icons when collapsed and expands on icon click', async ({ page }) => {
    await installSystemMocks(page);
    await page.goto('/system');
    await page.evaluate(() => {
      (window as unknown as { __noReload?: boolean }).__noReload = true;
    });

    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    await expect(page.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );

    const mainnav = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(mainnav.getByRole('link')).toHaveCount(5);
    for (const link of await mainnav.getByRole('link').all()) {
      await expect(link.locator('.nav-label')).toBeHidden();
      await expect(link.locator('.nav-icon')).toBeVisible();
    }
    await expect(page.getByRole('navigation', { name: 'System pages' })).toBeHidden();

    await mainnav.getByRole('link', { name: 'Channels' }).click();
    await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(page.getByRole('heading', { name: 'Channels', level: 1 })).toBeVisible();
    expect(
      await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload),
    ).toBe(true);
  });

  test('remembers a collapsed sidebar across reloads and keeps the footer aligned', async ({
    page,
  }) => {
    await installSystemMocks(page);
    await page.goto('/system');

    const footer = page.locator('footer');
    await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect
      .poll(() => footer.evaluate((element) => getComputedStyle(element).left))
      .toBe('244px');

    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    await expect(page.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(await page.evaluate(() => localStorage.getItem('nvr.sidebar.collapsed'))).toBe('true');
    await expect
      .poll(() => footer.evaluate((element) => getComputedStyle(element).left))
      .toBe('76px');

    await page.reload();
    await expect(page.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect
      .poll(() => footer.evaluate((element) => getComputedStyle(element).left))
      .toBe('76px');

    await page.getByRole('button', { name: 'Expand sidebar' }).click();
    await expect
      .poll(() => footer.evaluate((element) => getComputedStyle(element).left))
      .toBe('244px');
  });

  test('marks a task document stamped in the future as stale', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/scheduled-tasks', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...TASKS_DOC,
          updatedAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      }),
    );

    await page.goto('/system/tasks');
    await expect(page.locator('.freshness')).toContainText('Stale');
    await expect(page.locator('.freshness')).toContainText('device clock is ahead');
  });

  test('pauses and resumes the background preview task', async ({ page }) => {
    await installSystemMocks(page);
    let paused = false;
    await page.route('**/api/scheduled-tasks/pause', (route) => {
      paused = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...TASKS_DOC, state: 'held', held: true }),
      });
    });
    await page.route('**/api/scheduled-tasks/resume', (route) => {
      paused = false;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(TASKS_DOC),
      });
    });

    await page.goto('/system/tasks');
    await expect(page.getByText('Paused for recording')).toBeVisible();

    await page.getByRole('button', { name: 'Pause' }).click();
    await expect(page.getByText('Paused', { exact: true })).toBeVisible();
    await expect(
      page.getByText('Previews are paused. Resume to continue the queue.'),
    ).toBeVisible();
    expect(paused).toBe(true);

    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(page.getByText('Paused for recording')).toBeVisible();
    expect(paused).toBe(false);
  });

  test('opens the focused channel in the live grid', async ({ page }) => {
    await installSystemMocks(page);
    await page.goto('/channels');

    await page
      .locator('.channel-card', { hasText: 'Back Door' })
      .getByRole('link', { name: 'Open live view' })
      .click();

    await expect(page).toHaveURL(/\/\?channel=2$/);
    await expect(page.locator('.video-tile.tile-focused')).toHaveAttribute('data-channel-id', '2');
  });

  test('stays usable with an unavailable device and no warnings feed', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/system/info', (route) =>
      route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'device_unreachable' }),
      }),
    );
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'device_unreachable' }),
      }),
    );

    await page.goto('/system');
    await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'System information unavailable' }),
    ).toBeVisible();
    await expect(page.getByText(/Could not read device warnings/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Time', exact: true })).toBeVisible();
    await expect(
      page.locator('.warning-panel').getByRole('button', { name: 'Try again' }),
    ).toBeVisible();
  });

  test('shows serial, MAC, and device address on the system card', async ({ page }) => {
    await installSystemMocks(page);

    await page.goto('/system');
    await expect(page.getByRole('heading', { name: 'System', level: 1 })).toBeVisible();
    await expect(page.getByText('TEST-SERIAL-0000')).toBeVisible();
    await expect(page.getByText('02:00:00:00:00:00')).toBeVisible();
    await expect(page.getByText('192.0.2.10')).toBeVisible();
  });

  test('separates a dead media plane from a dead NVR', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          healthDocument({
            media: { reachable: false, checkedAt: '2026-12-01T12:00:00.000Z' },
          }),
        ),
      }),
    );

    await page.goto('/system');

    await expect(page.locator('.connection-label')).toHaveText('Media offline');
    await expect(page.getByRole('status')).toContainText(
      'The media server is unreachable. Live and playback video will not play.',
    );
  });

  test('shows the clock warning from the warnings feed', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          warnings: [
            {
              id: 'clock',
              severity: 'warn',
              message: 'The device clock is off by 305 seconds.',
              href: '/system/time',
            },
          ],
          incomplete: false,
          unavailable: [],
        }),
      }),
    );

    await page.goto('/system');

    await expect(page.locator('.warning-item')).toContainText(
      'The device clock is off by 305 seconds.',
    );
    await expect(page.getByRole('link', { name: 'Review' })).toHaveAttribute(
      'href',
      '/system/time',
    );
  });

  test('shows the wrong device clock in the header', async ({ page }) => {
    await installSystemMocks(page);
    await page.goto('/system');

    await expect(page.getByRole('link', { name: 'Clock 1970' })).toHaveAttribute(
      'href',
      '/system/time',
    );
  });

  test('does not claim healthy when the warnings feed is unavailable', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'warnings_unavailable',
          message: 'The dashboard could not read device warnings.',
        }),
      }),
    );

    await page.goto('/system');

    const panel = page.locator('.warning-panel');
    await expect(panel).toContainText('Could not read device warnings.');
    await expect(panel.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(panel).not.toContainText('No warnings');
    await expect(panel).not.toHaveClass(/warning-clear/);
  });

  test('shows derived warnings plus an incomplete line without a healthy claim', async ({
    page,
  }) => {
    await installSystemMocks(page);
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          warnings: [
            {
              id: 'clock',
              severity: 'warn',
              message: 'The device clock is off by 305 seconds.',
              href: '/system/time',
            },
          ],
          incomplete: true,
          unavailable: ['network'],
        }),
      }),
    );

    await page.goto('/system');

    const panel = page.locator('.warning-panel');
    await expect(panel).toContainText('The device clock is off by 305 seconds.');
    await expect(panel).toContainText('Some checks could not be read.');
    await expect(panel.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(panel).not.toContainText('No warnings');
    await expect(panel).not.toHaveClass(/warning-clear/);
  });

  test('shows a short healthy line for a complete empty warnings feed', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ warnings: [], incomplete: false, unavailable: [] }),
      }),
    );

    await page.goto('/system');

    await expect(page.locator('.warning-panel')).toContainText('No warnings.');
    await expect(page.locator('.warning-panel')).not.toContainText('hidden');
  });

  test('does not show a clock link when the device clock is healthy', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...HEALTH_DOC,
          clock: {
            deviceTime: '2026-12-01T12:00:00.000Z',
            serverTime: '2026-12-01T12:00:00.000Z',
            skewSeconds: 0,
            ok: true,
          },
        }),
      }),
    );

    await page.goto('/system');

    await expect(page.getByRole('link', { name: /^Clock / })).toHaveCount(0);
  });

  test('treats a drifted warnings shape as could-not-read, not healthy', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ warnings: 'not-an-array', incomplete: false, unavailable: [] }),
      }),
    );

    await page.goto('/system');

    const panel = page.locator('.warning-panel');
    await expect(panel).toContainText('Could not read device warnings.');
    await expect(panel.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(panel).not.toContainText('No warnings');
    await expect(panel).not.toHaveClass(/warning-clear/);
  });

  test('derives incomplete from unavailable alone', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ warnings: [], incomplete: false, unavailable: ['network'] }),
      }),
    );

    await page.goto('/system');

    const panel = page.locator('.warning-panel');
    await expect(panel).toContainText('Some checks could not be read.');
    await expect(panel).not.toContainText('No warnings');
    await expect(panel).not.toHaveClass(/warning-clear/);
  });

  test('shows the hidden count beside the list when some warnings are dismissed', async ({
    page,
  }) => {
    await installSystemMocks(page);
    await page.goto('/system');

    await expect(page.locator('.warning-item')).toHaveCount(3);
    await page.getByRole('button', { name: /Dismiss warning: UPnP is enabled/ }).click();

    const panel = page.locator('.warning-panel');
    await expect(page.locator('.warning-item')).toHaveCount(2);
    await expect(panel).toContainText('1 warning hidden.');
    await expect(panel).not.toContainText('No warnings.');

    await panel.getByRole('button', { name: 'Show' }).click();
    await expect(page.locator('.warning-item')).toHaveCount(3);
    await expect(panel).not.toContainText('hidden.');
    await expect(panel.getByRole('button', { name: 'Show' })).toHaveCount(0);
  });

  test('orders list, hidden count, then incomplete line when 1 of 3 is dismissed', async ({
    page,
  }) => {
    await installSystemMocks(page);
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          warnings: [
            {
              id: 'clock',
              severity: 'warn',
              message: 'The device clock is off by 305 seconds.',
              href: '/system/time',
            },
            {
              id: 'upnp',
              severity: 'warn',
              message: 'UPnP is enabled. Disable it unless the device must map its own ports.',
              href: '/system/network',
            },
            { id: 'offline', severity: 'info', message: '2 channels offline.', href: '/channels' },
          ],
          incomplete: true,
          unavailable: ['network'],
        }),
      }),
    );

    await page.goto('/system');
    await expect(page.locator('.warning-item')).toHaveCount(3);
    await page.getByRole('button', { name: /Dismiss warning: UPnP is enabled/ }).click();

    const panel = page.locator('.warning-panel');
    await expect(page.locator('.warning-item')).toHaveCount(2);
    await expect(panel).toContainText('1 warning hidden.');
    await expect(panel).toContainText('Some checks could not be read.');
    await expect(panel.getByRole('button', { name: 'Show' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(panel).not.toContainText('No warnings');
    await expect(panel).not.toHaveClass(/warning-clear/);

    const text = (await panel.textContent()) ?? '';
    expect(text.indexOf('The device clock is off by 305 seconds.')).toBeLessThan(
      text.indexOf('1 warning hidden.'),
    );
    expect(text.indexOf('1 warning hidden.')).toBeLessThan(
      text.indexOf('Some checks could not be read.'),
    );
  });

  test('reports hidden warnings instead of healthy when all are dismissed', async ({ page }) => {
    await installSystemMocks(page);
    await page.goto('/system');

    await expect(page.locator('.warning-item')).toHaveCount(3);
    for (const name of [
      /Dismiss warning: The device is in NTP mode/,
      /Dismiss warning: UPnP is enabled/,
      /Dismiss warning: 2 channels offline/,
    ]) {
      await page.getByRole('button', { name }).click();
    }

    const panel = page.locator('.warning-panel');
    await expect(panel).toContainText('3 warnings hidden.');
    await expect(panel).not.toContainText('No warnings');
    await expect(panel).not.toHaveClass(/warning-clear/);

    await panel.getByRole('button', { name: 'Show' }).click();
    await expect(page.locator('.warning-item')).toHaveCount(3);
  });

  test('keeps the incomplete line when the only warning is dismissed', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          warnings: [
            {
              id: 'clock',
              severity: 'warn',
              message: 'The device clock is off by 305 seconds.',
              href: '/system/time',
            },
          ],
          incomplete: true,
          unavailable: ['network'],
        }),
      }),
    );

    await page.goto('/system');
    await page.getByRole('button', { name: /Dismiss warning: The device clock/ }).click();

    const panel = page.locator('.warning-panel');
    await expect(panel).toContainText('1 warning hidden.');
    await expect(panel).toContainText('Some checks could not be read.');
    await expect(panel.getByRole('button', { name: 'Show' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(panel).not.toContainText('No warnings');
    await expect(panel).not.toHaveClass(/warning-clear/);
  });

  test('shows could-not-read after dismissal when the feed then fails', async ({ page }) => {
    await installSystemMocks(page);
    await page.goto('/system');
    await expect(page.locator('.warning-item')).toHaveCount(3);
    for (const name of [
      /Dismiss warning: The device is in NTP mode/,
      /Dismiss warning: UPnP is enabled/,
      /Dismiss warning: 2 channels offline/,
    ]) {
      await page.getByRole('button', { name }).click();
    }
    await expect(page.locator('.warning-panel')).toContainText('3 warnings hidden.');

    await page.unroute('**/api/warnings');
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'warnings_unavailable',
          message: 'The dashboard could not read device warnings.',
        }),
      }),
    );
    await page.reload();

    const panel = page.locator('.warning-panel');
    await expect(panel).toContainText('Could not read device warnings.');
    await expect(panel).not.toContainText('warnings hidden');
    await expect(panel).not.toContainText('No warnings');
    await expect(panel).not.toHaveClass(/warning-clear/);
  });

  test('reports a degraded device and a failed API without the same label', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(healthDocument({ degraded: true, warnings: ['deviceInfo'] })),
      }),
    );
    await page.goto('/system');
    await expect(page.locator('.connection-label')).toHaveText('Device offline');

    await page.route('**/api/health', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
    );
    await page.reload();
    await expect(page.locator('.connection-label')).toHaveText('API error');
    await expect(page.getByRole('status')).toContainText('Check the container log.');
  });

  test('says some checks failed when a non-core probe fails', async ({ page }) => {
    await installSystemMocks(page);
    await page.route('**/api/health', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(healthDocument({ warnings: ['storage'] })),
      }),
    );

    await page.goto('/system');

    await expect(page.locator('.connection-label')).toHaveText('Some checks failed');
    await expect(page.getByRole('status')).toContainText('Some device checks did not respond.');
    await expect(page.getByRole('status')).not.toContainText('storage');
  });

  test('shows when the view was last checked', async ({ page }) => {
    await installSystemMocks(page);

    await page.goto('/system');

    await expect(page.locator('.freshness')).toContainText('Checked');
    await expect(page.locator('.freshness')).not.toContainText('Stale');
  });

  test('dismisses one warning across reloads and reappears when it changes', async ({ page }) => {
    await installSystemMocks(page);
    await page.goto('/system');

    await expect(page.locator('.warning-item')).toHaveCount(3);
    await page.getByRole('button', { name: /Dismiss warning: UPnP is enabled/ }).click();
    await expect(page.locator('.warning-item')).toHaveCount(2);

    await page.reload();
    await expect(page.locator('.warning-item')).toHaveCount(2);

    // The same id with a new message is a new warning, not the dismissed one.
    await page.unroute('**/api/warnings');
    await page.route('**/api/warnings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          warnings: [
            ...WARNINGS_DOC.warnings.filter((warning) => warning.id !== 'upnp'),
            {
              id: 'upnp',
              severity: 'warn',
              message: 'UPnP was re-enabled on the device.',
              href: '/system/network',
            },
          ],
          incomplete: false,
          unavailable: [],
        }),
      }),
    );
    await page.reload();
    await expect(page.getByText('UPnP was re-enabled on the device.')).toBeVisible();
  });

  test('says when the device reports no DNS server', async ({ page }) => {
    await installSystemMocks(page);
    await page.unroute('**/api/system/network');
    await page.route('**/api/system/network', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...NETWORK_DOC,
          primaryDns: '0.0.0.0',
          secondaryDns: '0.0.0.0',
        }),
      }),
    );

    await page.goto('/system/network');

    await expect(page.getByText('Not configured')).toHaveCount(2);
    await expect(page.getByTestId('dns-missing')).toContainText('pool.ntp.org cannot resolve');
  });
});
