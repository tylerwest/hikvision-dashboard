import { describe, expect, it } from 'vitest';
import { DeviceLogService, type LogClient } from '../src/isapi/logs.js';
import { buildTestApp, login } from './helpers.js';

interface LogEntry {
  metaId: string;
  time: string;
  user?: string;
  ip?: string;
}

/** Answers each post with the slice the device's offset/limit selects. */
class FakeLogClient implements LogClient {
  readonly posts: Array<{ path: string; body: string }> = [];
  private readonly entries: LogEntry[];

  constructor(entries: LogEntry[]) {
    this.entries = entries;
  }

  async post<T>(path: string, body: string): Promise<T> {
    this.posts.push({ path, body });
    const offset = Number(/<searchResultPostion>(\d+)</.exec(body)?.[1] ?? 0);
    const limit = Number(/<maxResults>(\d+)</.exec(body)?.[1] ?? 50);
    return logDocument(this.entries.slice(offset, offset + limit)) as T;
  }
}

function logDocument(
  entries: Array<{ metaId: string; time: string; user?: string; ip?: string }>,
): unknown {
  return {
    CMSearchResult: {
      responseStatus: 'true',
      responseStatusStrg: 'MORE',
      numOfMatches: entries.length,
      matchList: {
        searchMatchItem: entries.map((entry) => ({
          logDescriptor: {
            metaId: entry.metaId,
            StartDateTime: entry.time,
            userName: entry.user ?? '',
            ipAddress: entry.ip ?? '0.0.0.0',
          },
        })),
      },
    },
  };
}

function setup(entries: LogEntry[]) {
  const client = new FakeLogClient(entries);
  const { app } = buildTestApp({
    authenticate: async (user, pass) => user === 'admin' && pass === 'test-password',
    logsService: new DeviceLogService({ client }),
  });
  return { app, client };
}

const QUERY = 'start=2026-12-10T00:00:00&end=2026-12-10T23:59:59';

describe('device log routes', () => {
  it('requires a session', async () => {
    const { app } = setup([]);
    const response = await app.inject({ method: 'GET', url: `/api/system/logs?${QUERY}` });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('returns a filtered page with readable entries, most recent first', async () => {
    const { app, client } = setup([
      { metaId: 'log.hikvision.com/Alarm/motionStart/2', time: '2026-12-10T00:01:57Z' },
      { metaId: 'log.hikvision.com/Alarm/motionStart/1', time: '2026-12-10T00:03:00Z' },
    ]);
    const { sid } = await login(app);

    const response = await app.inject({
      method: 'GET',
      url: `/api/system/logs?${QUERY}&major=Alarm&minor=motionStart`,
      cookies: { sid: sid as string },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      major: 'Alarm',
      minor: 'motionStart',
      start: '2026-12-10T00:00:00',
      end: '2026-12-10T23:59:59',
      items: [
        {
          time: '2026-12-10T00:03:00Z',
          major: 'Alarm',
          minor: 'motionStart',
          channel: 1,
          userName: null,
          ipAddress: '0.0.0.0',
        },
        {
          time: '2026-12-10T00:01:57Z',
          major: 'Alarm',
          minor: 'motionStart',
          channel: 2,
          userName: null,
          ipAddress: '0.0.0.0',
        },
      ],
    });
    expect(client.posts[0]?.body).toContain('<metaId>log.std-cgi.com/Alarm/motionStart</metaId>');
    await app.close();
  });

  it('ignores a minor type without a major type', async () => {
    const { app, client } = setup([]);
    const { sid } = await login(app);

    const response = await app.inject({
      method: 'GET',
      url: `/api/system/logs?${QUERY}&minor=motionStart`,
      cookies: { sid: sid as string },
    });

    expect(response.statusCode).toBe(200);
    expect(client.posts[0]?.body).toContain('<metaId>log.std-cgi.com</metaId>');
    await app.close();
  });

  it('rejects an inverted range and unsafe tokens', async () => {
    const { app } = setup([]);
    const { sid } = await login(app);

    const inverted = await app.inject({
      method: 'GET',
      url: '/api/system/logs?start=2026-12-10T23:00:00&end=2026-12-10T00:00:00',
      cookies: { sid: sid as string },
    });
    const unsafe = await app.inject({
      method: 'GET',
      url: `/api/system/logs?${QUERY}&major=Alarm%2Fbad`,
      cookies: { sid: sid as string },
    });

    expect(inverted.statusCode).toBe(400);
    expect(unsafe.statusCode).toBe(400);
    await app.close();
  });

  it('exports the filtered range as CSV with readable labels, most recent first', async () => {
    const { app } = setup([
      {
        metaId: 'log.hikvision.com/Infomation/hddInfo',
        time: '2026-12-10T01:00:00Z',
        user: 'admin',
        ip: '192.0.2.20',
      },
      {
        metaId: 'log.hikvision.com/Infomation/hddInfo',
        time: '2026-12-10T03:04:05Z',
        user: 'admin',
        ip: '192.0.2.20',
      },
    ]);
    const { sid } = await login(app);

    const response = await app.inject({
      method: 'GET',
      url: `/api/system/logs/export?${QUERY}`,
      cookies: { sid: sid as string },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/csv');
    expect(response.headers['content-disposition']).toContain('attachment; filename="device-log-');
    expect(response.body).toContain(
      '"Time","Major type","Minor type","Channel","User","IP address"',
    );
    expect(response.body).toContain('"2026-12-10 03:04:05","Information","HDD info"');
    expect(response.body.indexOf('2026-12-10 03:04:05')).toBeLessThan(
      response.body.indexOf('2026-12-10 01:00:00'),
    );
    await app.close();
  });
});
