import { expect, test, type Page, type Route } from '@playwright/test';
import { healthDocument } from './fixtures/health';

const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const WEB_HOST = new URL(WEB_URL).hostname;

const HEALTH_DOC = healthDocument({
  channels: [
    { id: 1, name: 'Front Door', online: true, main: 101, sub: 102 },
    { id: 2, name: 'Back Door', online: true, main: 201, sub: 202 },
  ],
});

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
];

const CHANNELS_WITHOUT_STREAM_PARAMS = [
  {
    ...CHANNELS_DOC[0],
    streamParams: { main: null, sub: null },
  },
];

const CHANNELS_WITH_KNOWN_STREAM_PARAMS = [
  {
    ...CHANNELS_DOC[0],
    streamParams: {
      main: { codec: 'H.264', width: 2560, height: 1440, bitrateKbps: 4096, frameRate: 25 },
      sub: { codec: 'H.264', width: 640, height: 480, bitrateKbps: 512, frameRate: 25 },
    },
  },
];

const TIME_DOC = {
  timeMode: 'NTP',
  localTime: '1970-05-12T00:23:18-07:00',
  timeZone: 'CST+7:00:00',
  serverTime: '2026-12-01T12:00:00.000Z',
  skewSeconds: -1_795_812_000,
  ok: false,
  ntpServers: [{ id: 1, addressingType: 'hostname', hostName: 'old.example', portNo: 123 }],
  ntpConfigured: true,
  recommendedNtp: { hostName: 'pool.ntp.org', portNo: 123 },
};

const MOTION_DOC = {
  kind: 'motion',
  channel: 1,
  hash: 'motion-hash',
  enabled: true,
  sensitivityLevel: 4,
  rows: 4,
  columns: 4,
  gridMap: 'ffff',
};

const PRIVACY_DOC = {
  kind: 'privacy',
  channel: 1,
  hash: 'privacy-hash',
  enabled: true,
  scale: { width: 704, height: 576 },
  regions: [
    {
      id: 1,
      points: [
        { x: 10, y: 20 },
        { x: 200, y: 20 },
        { x: 200, y: 300 },
        { x: 10, y: 300 },
      ],
    },
  ],
};

const LINE_DOC = {
  kind: 'line',
  channel: 1,
  hash: 'line-hash',
  enabled: true,
  scale: { width: 1000, height: 1000 },
  items: [
    {
      id: 1,
      enabled: true,
      sensitivityLevel: 50,
      direction: 'left-right',
      points: [
        { x: 100, y: 200 },
        { x: 800, y: 900 },
      ],
    },
  ],
};

const FIELD_DOC = {
  kind: 'field',
  channel: 1,
  hash: 'field-hash',
  enabled: true,
  scale: { width: 1000, height: 1000 },
  regions: [
    {
      id: 1,
      sensitivityLevel: 50,
      timeThreshold: 0,
      objectOccupation: 1,
      points: [
        { x: 100, y: 100 },
        { x: 500, y: 100 },
        { x: 500, y: 500 },
        { x: 100, y: 500 },
      ],
    },
  ],
};

const OSD_DOC = {
  kind: 'osd',
  channel: 1,
  hash: 'osd-hash',
  scale: { width: 704, height: 576 },
  textOverlays: [
    { id: 1, enabled: true, positionX: 10, positionY: 20, text: 'Lobby' },
    { id: 2, enabled: false, positionX: 300, positionY: 200, text: '' },
  ],
  channelName: { enabled: true, x: 576, y: 544 },
  dateTime: { enabled: true, x: 0, y: 0 },
};

const PLAN_DOC = {
  trackId: '101',
  hash: 'plan-hash',
  days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(
    (day) => ({
      day,
      startTime: '00:00:00',
      endTime: '00:00:00',
      record: true,
      log: false,
      saveImg: false,
      recordingMode: 'CMR',
    }),
  ),
};

const AUDIT_DOC = {
  total: 1,
  limit: 25,
  offset: 0,
  items: [
    {
      id: 'audit-1',
      ts: '2026-12-01T12:00:00.000Z',
      userName: 'admin',
      action: 'channel.name.write',
      target: '/ISAPI/ContentMgmt/InputProxy/channels/1',
      requestSha256: 'aaaaaaaaaaaaaaaaaaaa',
      afterSha256: 'bbbbbbbbbbbbbbbbbbbb',
      statusCode: null,
      subStatusCode: null,
      changes: [{ field: 'name', before: 'Front', after: 'Front Door' }],
      result: 'success',
      errorCode: null,
      errorMessage: null,
    },
  ],
};

interface Mocks {
  writes: Array<{ method: string; path: string; body: unknown }>;
}

async function installEditorMocks(
  page: Page,
  channelsDoc: unknown = CHANNELS_DOC,
  options: { failStreamWrite?: boolean } = {},
): Promise<Mocks> {
  const writes: Mocks['writes'] = [];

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

  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  // Fallback first: Playwright matches the most recently registered route, so
  // every specific route below wins over this catch-all.
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET') {
      const documents: Record<string, unknown> = {
        '/api/system/time': TIME_DOC,
        '/api/system/timezones': [
          {
            id: 'America/Edmonton',
            group: 'North America',
            label: 'America/Edmonton',
            token: 'CST+6:00:00',
          },
          { id: 'UTC', group: 'UTC', label: 'UTC', token: 'UTC+0:00:00' },
        ],
        '/api/editors/1/motion': MOTION_DOC,
        '/api/editors/1/privacy': PRIVACY_DOC,
        '/api/editors/1/line': LINE_DOC,
        '/api/editors/1/field': FIELD_DOC,
        '/api/editors/1/osd': OSD_DOC,
        '/api/channels/1/plan': PLAN_DOC,
      };
      const document = documents[path];
      return document === undefined ? json(route, {}) : json(route, document);
    }

    const body = request.postDataJSON();
    writes.push({ method: request.method(), path, body });

    if (options.failStreamWrite && path.startsWith('/api/channels/1/streams/')) {
      return json(
        route,
        { error: 'stream_write_failed', message: 'The device rejected the stream change.' },
        500,
      );
    }

    if (path === '/api/system/time/zone') {
      return json(route, {
        ok: true,
        timeZone: body.timeZone,
        localTime: '2026-12-02T12:00:00-07:00',
      });
    }
    if (path === '/api/system/time/ntp') {
      return json(route, { ok: true, ntp: body, timeMode: 'NTP', hash: 'ntp' });
    }
    if (path === '/api/system/time/ntp/check') {
      return json(route, {
        ok: true,
        host: body.hostName,
        port: body.portNo,
        serverTime: '2026-12-02T12:00:00.000Z',
        offsetMs: 4,
        stratum: 2,
        synchronized: true,
      });
    }
    if (path === '/api/channels/1') {
      return json(route, { ok: true, channel: { id: 1, name: body.name }, hash: 'c' });
    }
    if (path.startsWith('/api/editors/1/motion')) {
      return json(route, { ...MOTION_DOC, ...body, hash: 'motion-saved' });
    }
    if (path.startsWith('/api/editors/1/privacy')) {
      return json(route, { ...PRIVACY_DOC, ...body, hash: 'privacy-saved' });
    }
    if (path.startsWith('/api/editors/1/line')) {
      return json(route, { ...LINE_DOC, ...body, hash: 'line-saved' });
    }
    if (path.startsWith('/api/editors/1/field')) {
      return json(route, { ...FIELD_DOC, ...body, hash: 'field-saved' });
    }
    if (path.startsWith('/api/editors/1/osd')) {
      return json(route, { ...OSD_DOC, ...body, hash: 'osd-saved' });
    }
    if (path === '/api/channels/1/plan') {
      return json(route, { ok: true, plan: { ...PLAN_DOC, ...body, hash: 'plan-saved' } });
    }
    return json(route, { ok: true });
  });

  await page.route('**/api/session', (route) =>
    json(route, {
      user: { name: 'admin' },
      csrfToken: 'mock-csrf',
      expiresAt: '2026-12-02T12:00:00.000Z',
    }),
  );
  await page.route('**/api/health', (route) => json(route, HEALTH_DOC));
  await page.route('**/api/system/throughput', (route) =>
    json(route, { networkRxBytesPerSecond: 12_500_000, sampledAt: new Date().toISOString() }),
  );
  await page.route(/\/api\/channels(\?.*)?$/, async (route) => {
    if (new URL(route.request().url()).searchParams.get('refresh') === '1') {
      // Hold the response briefly so the Checking… state is observable.
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return json(route, channelsDoc);
  });
  await page.route('**/api/warnings', (route) =>
    json(route, { warnings: [], incomplete: false, unavailable: [] }),
  );
  await page.route('**/api/audit**', (route) => json(route, AUDIT_DOC));
  await page.route('**/api/channels/1/snapshot', (route) =>
    route.fulfill({ status: 404, body: '' }),
  );

  return { writes };
}

async function dragAcrossCells(page: Page, indexes: number[]) {
  const cells = page.locator('.motion-cell');
  await cells.nth(indexes[0]!).scrollIntoViewIfNeeded();
  const first = await cells.nth(indexes[0]!).boundingBox();
  if (!first) throw new Error('The first motion cell is not visible.');
  await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
  await page.mouse.down();
  for (const index of indexes.slice(1)) {
    const box = await cells.nth(index).boundingBox();
    if (!box) throw new Error(`The motion cell at index ${index} is not visible.`);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  }
  await page.mouse.up();
}

test.describe('Safe writes and editors (mocked device)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Mocked editor checks run on Chromium',
  );

  test('writes the device time zone from the time page', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/system/time');

    await page.getByLabel('Time zone').selectOption('America/Edmonton');
    await page.getByRole('button', { name: 'Save time zone' }).click();

    await expect(page.getByText('Time zone saved and verified.')).toBeVisible();
    const write = writes.find((entry) => entry.path === '/api/system/time/zone');
    expect(write?.body).toEqual({ timeZone: 'CST+6:00:00' });
  });

  test('configures and tests the NTP server', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/system/time');

    await page.getByLabel('NTP server').fill('pool.ntp.org');
    await page.getByRole('button', { name: 'Save NTP server' }).click();
    await expect(
      page.getByText('NTP server saved and the device switched to NTP mode.'),
    ).toBeVisible();
    expect(writes.find((entry) => entry.path === '/api/system/time/ntp')?.body).toMatchObject({
      hostName: 'pool.ntp.org',
      portNo: 123,
    });

    await page.getByRole('button', { name: 'Test NTP server' }).click();
    await expect(page.getByText(/NTP server responded/)).toBeVisible();
  });

  test('renames a channel and edits every drawing editor', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await expect(page.getByRole('heading', { name: 'Channel name' })).toBeVisible();

    await page.getByLabel('Name').fill('Renamed Camera');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(page.getByText('Name saved and verified.')).toBeVisible();
    expect(writes.find((entry) => entry.path === '/api/channels/1')?.body).toMatchObject({
      name: 'Renamed Camera',
    });

    await page.getByRole('tab', { name: 'Motion' }).click();
    await expect(page.getByRole('heading', { name: 'Motion detection grid' })).toBeVisible();
    await page.locator('.motion-cell').first().click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Motion grid saved and verified.')).toBeVisible();
    expect(writes.find((entry) => entry.path === '/api/editors/1/motion')?.body).toMatchObject({
      gridMap: '7fff',
    });

    await page.getByRole('tab', { name: 'Privacy' }).click();
    await expect(page.getByRole('heading', { name: 'Privacy mask' })).toBeVisible();
    await page.getByLabel('Mask enabled').click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Privacy mask saved and verified.')).toBeVisible();
    expect(writes.find((entry) => entry.path === '/api/editors/1/privacy')?.body).toMatchObject({
      enabled: false,
    });

    await page.getByRole('tab', { name: 'Line' }).click();
    await expect(page.getByRole('heading', { name: 'Line crossing detection' })).toBeVisible();
    await page.getByLabel('Rule enabled').click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Line rule saved and verified.')).toBeVisible();
    expect(writes.find((entry) => entry.path === '/api/editors/1/line')?.body).toMatchObject({
      items: [expect.objectContaining({ enabled: false })],
    });

    await page.getByRole('tab', { name: 'Field' }).click();
    await expect(page.getByRole('heading', { name: 'Field detection' })).toBeVisible();
    await page.getByLabel('Field detection enabled').click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Field rule saved and verified.')).toBeVisible();
    expect(writes.find((entry) => entry.path === '/api/editors/1/field')?.body).toMatchObject({
      enabled: false,
    });

    await page.getByRole('tab', { name: 'OSD' }).click();
    await expect(page.getByRole('heading', { name: 'OSD overlays' })).toBeVisible();
    await page.getByLabel('Text', { exact: true }).fill('Driveway');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('OSD overlays saved and verified.')).toBeVisible();
  });

  test('paints motion cells by dragging and keeps one undo step per stroke', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Motion' }).click();
    await expect(page.getByRole('heading', { name: 'Motion detection grid' })).toBeVisible();

    const cells = page.locator('.motion-cell');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(cells.nth(0)).toHaveAttribute('aria-pressed', 'false');

    await dragAcrossCells(page, [0, 1, 2]);
    for (const index of [0, 1, 2]) {
      await expect(cells.nth(index)).toHaveAttribute('aria-pressed', 'true');
    }

    await page.getByRole('button', { name: 'Undo' }).click();
    for (const index of [0, 1, 2]) {
      await expect(cells.nth(index)).toHaveAttribute('aria-pressed', 'false');
    }

    await page.getByRole('button', { name: 'Redo' }).click();
    for (const index of [0, 1, 2]) {
      await expect(cells.nth(index)).toHaveAttribute('aria-pressed', 'true');
    }

    // Starting on an active cell clears the whole stroke.
    await dragAcrossCells(page, [0, 1, 2]);
    for (const index of [0, 1, 2]) {
      await expect(cells.nth(index)).toHaveAttribute('aria-pressed', 'false');
    }

    await dragAcrossCells(page, [0, 1, 2]);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Motion grid saved and verified.')).toBeVisible();

    expect(writes.find((entry) => entry.path === '/api/editors/1/motion')?.body).toMatchObject({
      gridMap: 'e000',
    });

    await cells.nth(3).focus();
    await page.keyboard.press('Enter');
    await expect(cells.nth(3)).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Space');
    await expect(cells.nth(3)).toHaveAttribute('aria-pressed', 'false');
  });

  test('lists OSD text boxes and selects one from the frame', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'OSD' }).click();
    await expect(page.getByRole('heading', { name: 'OSD overlays' })).toBeVisible();

    const rows = page.getByRole('list', { name: 'Overlays' }).getByRole('button');
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(2)).toContainText('Lobby');
    await expect(rows.nth(2)).toContainText('Enabled');
    await expect(rows.nth(3)).toContainText('Empty');
    await expect(rows.nth(3)).toContainText('Disabled');
    await expect(rows.nth(2)).toHaveAttribute('aria-pressed', 'true');

    // Clicking a configured box shows its values below.
    await page.getByRole('button', { name: 'Text overlay 2' }).click();
    await expect(page.getByRole('heading', { name: 'Editing Text 2' })).toBeVisible();
    await expect(page.getByLabel('Text', { exact: true })).toHaveValue('');
    await expect(page.getByRole('checkbox', { name: 'Show this text overlay' })).not.toBeChecked();

    await page.getByLabel('Text', { exact: true }).fill('Gate');
    await page.getByRole('checkbox', { name: 'Show this text overlay' }).check();
    await expect(rows.nth(3)).toContainText('Gate');
    await expect(rows.nth(3)).toContainText('Enabled');

    // Pressing a box selects it before the drag begins and it stays selected.
    await rows.nth(2).click();
    await expect(page.getByRole('heading', { name: 'Editing Text 1' })).toBeVisible();
    const box = page.getByRole('button', { name: 'Text overlay 2' });
    // Clicking a list row above can scroll the stage partly out of view; centre
    // the box first so the press lands inside the viewport.
    await box.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
    const start = await box.boundingBox();
    if (!start) throw new Error('The second OSD text box is not visible.');
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await expect(page.getByRole('heading', { name: 'Editing Text 2' })).toBeVisible();
    await page.mouse.move(start.x + start.width / 2 + 30, start.y + start.height / 2 + 20, {
      steps: 4,
    });
    await page.mouse.up();
    await expect(page.getByRole('heading', { name: 'Editing Text 2' })).toBeVisible();
    await expect(box).toHaveClass(/osd-box-selected/);

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('OSD overlays saved and verified.')).toBeVisible();

    const write = writes.find((entry) => entry.path === '/api/editors/1/osd');
    expect((write?.body as { textOverlays: unknown[] }).textOverlays).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 1, text: 'Lobby' }),
        expect.objectContaining({ id: 2, text: 'Gate', enabled: true }),
      ]),
    );
  });

  test('lists and edits the date/time and channel-name overlays', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'OSD' }).click();
    await expect(page.getByRole('heading', { name: 'OSD overlays' })).toBeVisible();

    const rows = page.getByRole('list', { name: 'Overlays' }).getByRole('button');
    await expect(rows.nth(0)).toContainText('Date & time');
    await expect(rows.nth(0)).toContainText('Enabled');
    await expect(rows.nth(1)).toContainText('Channel name');
    await expect(rows.nth(1)).toContainText('Enabled');

    await rows.nth(0).click();
    await expect(page.getByRole('heading', { name: 'Editing date & time' })).toBeVisible();
    await expect(page.getByText('Text is set by the device clock.')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Show date & time overlay' }).uncheck();
    await expect(rows.nth(0)).toContainText('Disabled');

    const dateBox = page.getByRole('button', { name: 'Date and time overlay' });
    const dateStart = await dateBox.boundingBox();
    if (!dateStart) throw new Error('The date/time overlay is not visible.');
    await page.mouse.move(dateStart.x + dateStart.width / 2, dateStart.y + dateStart.height / 2);
    await page.mouse.down();
    await expect(page.getByRole('heading', { name: 'Editing date & time' })).toBeVisible();
    await page.mouse.move(dateStart.x + dateStart.width / 2 + 30, dateStart.y + 20, { steps: 4 });
    await page.mouse.up();
    await expect(dateBox).toHaveClass(/osd-box-selected/);

    await rows.nth(1).click();
    await expect(page.getByRole('heading', { name: 'Editing channel name' })).toBeVisible();
    await expect(page.getByText('Text uses the channel name.')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Show channel name overlay' }).uncheck();
    await expect(rows.nth(1)).toContainText('Disabled');

    const channelBox = page.getByRole('button', { name: 'Channel name overlay' });
    const channelStart = await channelBox.boundingBox();
    if (!channelStart) throw new Error('The channel-name overlay is not visible.');
    await page.mouse.move(channelStart.x + channelStart.width / 2, channelStart.y + 20);
    await page.mouse.down();
    await expect(page.getByRole('heading', { name: 'Editing channel name' })).toBeVisible();
    await page.mouse.move(channelStart.x + channelStart.width / 2 + 20, channelStart.y + 20, {
      steps: 4,
    });
    await page.mouse.up();
    await expect(channelBox).toHaveClass(/osd-box-selected/);

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('OSD overlays saved and verified.')).toBeVisible();

    const write = writes.find((entry) => entry.path === '/api/editors/1/osd');
    expect(write?.body).toMatchObject({
      dateTime: { enabled: false },
      channelName: { enabled: false },
    });
  });

  test('supports canvas add, Esc reset, Delete, undo, and redo', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Privacy' }).click();
    await expect(page.getByRole('heading', { name: 'Privacy mask' })).toBeVisible();

    const canvas = page.getByRole('img', { name: 'Privacy mask region 1' });
    await canvas.click({ position: { x: 120, y: 120 } });

    // Esc resets the draft to the last device read (four points).
    await page.keyboard.press('Escape');
    await expect(page.getByText('No changes')).toBeVisible();

    // Delete removes the last point, undo restores it, redo removes it again.
    await page.keyboard.press('Delete');
    await expect(page.getByText('Unsaved changes')).toBeVisible();
    await page.getByRole('button', { name: 'Undo' }).click();
    await page.getByRole('button', { name: 'Redo' }).click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Privacy mask saved and verified.')).toBeVisible();

    const write = writes.find((entry) => entry.path === '/api/editors/1/privacy');
    const regions = (write?.body as { regions: Array<{ points: unknown[] }> }).regions;
    expect(regions[0]?.points).toHaveLength(3);
  });

  test('edits the seven-day recording plan', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Recording' }).click();
    await expect(page.getByRole('heading', { name: 'Recording plan' })).toBeVisible();
    await expect(page.locator('.recording-plan-table tbody tr')).toHaveCount(7);

    await page.getByLabel('Monday start time').fill('08:00:00');
    await page.getByLabel('Monday end time').fill('18:00:00');
    await page.getByRole('button', { name: 'Save plan' }).click();
    await expect(page.getByText('Recording plan saved and verified.')).toBeVisible();

    const write = writes.find((entry) => entry.path === '/api/channels/1/plan');
    expect(write?.body).toMatchObject({
      days: expect.arrayContaining([
        expect.objectContaining({ day: 'Monday', startTime: '08:00:00', endTime: '18:00:00' }),
      ]),
    });
  });

  test('does not offer a stream form when stream settings are not reported', async ({ page }) => {
    const channelRequests: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname === '/api/channels') {
        channelRequests.push(request.url());
      }
    });
    const { writes } = await installEditorMocks(page, CHANNELS_WITHOUT_STREAM_PARAMS);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Main stream' }).click();

    await expect(
      page.getByText('Stream settings are not available from the device.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save stream' })).toHaveCount(0);
    await expect(page.getByLabel('Bitrate (kbps)')).toHaveCount(0);
    await expect(page.getByLabel('Frame rate (fps)')).toHaveCount(0);

    const refreshRequestsBefore = channelRequests.filter((url) => url.includes('refresh=1')).length;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('button', { name: 'Checking…' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(
      page.getByText('Stream settings are not available from the device.'),
    ).toBeVisible();
    expect(channelRequests.filter((url) => url.includes('refresh=1')).length).toBeGreaterThan(
      refreshRequestsBefore,
    );
    expect(channelRequests.some((url) => url.includes('/api/channels?refresh=1'))).toBe(true);
    expect(writes.filter((entry) => entry.path.includes('/streams/'))).toEqual([]);
  });

  test('marks unreported stream fields and disables save', async ({ page }) => {
    const { writes } = await installEditorMocks(page);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Main stream' }).click();

    await expect(page.getByLabel('Resolution')).toHaveValue('2560x1440');
    await expect(page.getByLabel('Bitrate (kbps)')).toHaveValue('4096');
    await expect(
      page.locator('.channel-editor').getByText('Not reported', { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel('Frame rate (fps)')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save stream' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(writes.filter((entry) => entry.path.includes('/streams/'))).toEqual([]);
  });

  test('saves the stream when every setting is reported', async ({ page }) => {
    const { writes } = await installEditorMocks(page, CHANNELS_WITH_KNOWN_STREAM_PARAMS);
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Main stream' }).click();
    await page.getByRole('button', { name: 'Save stream' }).click();

    await expect(page.getByText('Stream saved and verified.')).toBeVisible();
    const write = writes.find((entry) => entry.path === '/api/channels/1/streams/main');
    expect(write?.method).toBe('PUT');
    expect(write?.body).toEqual({
      width: 2560,
      height: 1440,
      bitrateKbps: 4096,
      frameRate: 25,
    });
  });

  test('rolls the stream fields back to the device values when the write fails', async ({
    page,
  }) => {
    const { writes } = await installEditorMocks(page, CHANNELS_WITH_KNOWN_STREAM_PARAMS, {
      failStreamWrite: true,
    });
    await page.goto('/channels');

    await page.getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Main stream' }).click();
    await page.getByLabel('Bitrate (kbps)').fill('2048');
    await page.getByRole('button', { name: 'Save stream' }).click();

    await expect(page.locator('.channel-editor').getByRole('alert')).toHaveText(
      'The device rejected the stream change.',
    );
    await expect(page.getByText('Stream saved and verified.')).toHaveCount(0);
    await expect(page.getByLabel('Resolution')).toHaveValue('2560x1440');
    await expect(page.getByLabel('Bitrate (kbps)')).toHaveValue('4096');
    await expect(page.getByLabel('Frame rate (fps)')).toHaveValue('25');
    const write = writes.find((entry) => entry.path === '/api/channels/1/streams/main');
    expect(write?.method).toBe('PUT');
    expect(write?.body).toMatchObject({ bitrateKbps: 2048 });
  });

  test('renders the admin audit log with a change summary', async ({ page }) => {
    await installEditorMocks(page);
    await page.goto('/system/audit');

    await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'admin', exact: true })).toBeVisible();
    await expect(page.getByText('channel.name.write')).toBeVisible();
    await expect(page.getByText('/ISAPI/ContentMgmt/InputProxy/channels/1')).toBeVisible();
    await expect(page.getByText('Success', { exact: true })).toBeVisible();
    await expect(page.getByText('name: Front → Front Door')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Hashes' })).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: 'Device status' })).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: 'Change' })).toBeVisible();
  });
});
