import { describe, expect, it } from 'vitest';
import {
  LOG_MAJORS,
  LOG_PAGE_SIZE,
  DeviceLogService,
  logMetaId,
  logSearchBody,
  majorLabel,
  minorLabel,
  parseLogSearch,
  parseMetaId,
  wallClock,
  wallClockFromIso,
  type LogClient,
} from '../src/isapi/logs.js';
import { IsapiParseError } from '../src/isapi/errors.js';

function logDocument(
  status: 'OK' | 'MORE',
  entries: Array<{
    metaId: string;
    time: string;
    user?: string;
    ip?: string;
  }>,
): unknown {
  return {
    CMSearchResult: {
      responseStatus: 'true',
      responseStatusStrg: status,
      numOfMatches: entries.length,
      matchList: {
        searchMatchItem: entries.map((entry) => ({
          logDescriptor: {
            metaId: entry.metaId,
            StartDateTime: entry.time,
            localId: '',
            paraType: '',
            userName: entry.user ?? '',
            ipAddress: entry.ip ?? '0.0.0.0',
          },
        })),
      },
    },
  };
}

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
    const limit = Number(/<maxResults>(\d+)</.exec(body)?.[1] ?? LOG_PAGE_SIZE);
    return logDocument('MORE', this.entries.slice(offset, offset + limit)) as T;
  }
}

function logEntries(count: number): LogEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    metaId: 'log.hikvision.com/Alarm/motionStart/1',
    time: `2026-12-10T00:${String(index).padStart(2, '0')}:00Z`,
  }));
}

describe('device log search', () => {
  it('builds the metaId filter the firmware accepts', () => {
    expect(logMetaId()).toBe('log.std-cgi.com');
    expect(logMetaId('Alarm')).toBe('log.std-cgi.com/Alarm');
    expect(logMetaId('Alarm', 'motionStart')).toBe('log.std-cgi.com/Alarm/motionStart');
    // A minor type without a major has no meaning on this firmware.
    expect(logMetaId(null, 'motionStart')).toBe('log.std-cgi.com');
    expect(logMetaId('Alarm', 'bad token')).toBe('log.std-cgi.com/Alarm');
  });

  it('labels the firmware Information spelling honestly', () => {
    expect(majorLabel('Infomation')).toBe('Information');
    expect(majorLabel('Operation')).toBe('Operation');
    expect(LOG_MAJORS.map((entry) => entry.token)).toContain('Infomation');
  });

  it('builds the CMSearchDescription with the misspelled cursor', () => {
    const body = logSearchBody({
      major: 'Alarm',
      minor: 'motionStart',
      start: '2026-12-10T00:00:00',
      end: '2026-12-10T23:59:59',
      offset: 50,
      limit: LOG_PAGE_SIZE,
      searchId: '{TEST}',
    });
    expect(body).toContain('<metaId>log.std-cgi.com/Alarm/motionStart</metaId>');
    expect(body).toContain('<startTime>2026-12-10T00:00:00Z</startTime>');
    expect(body).toContain('<searchResultPostion>50</searchResultPostion>');
    expect(body).toContain('<maxResults>50</maxResults>');
    expect(body).not.toContain('searchResultPosition');
  });

  it('normalizes wall clock input and reads it back', () => {
    expect(wallClock('2026-12-10T08:15')).toBe('2026-12-10T08:15:00Z');
    expect(wallClockFromIso('2026-12-10T15:34:31-06:00')).toBe('2026-12-10T15:34:31');
    expect(wallClockFromIso(null)).toBeNull();
  });

  it('parses entries, channel, user, and IP', () => {
    const page = parseLogSearch(
      logDocument('MORE', [
        {
          metaId: 'log.hikvision.com/Alarm/motionStart/1',
          time: '2026-12-10T00:01:57Z',
          ip: '192.0.2.20',
        },
        {
          metaId: 'log.hikvision.com/Operation/remoteLogin',
          time: '2026-12-10T00:02:00Z',
          user: 'admin',
        },
      ]),
      2,
    );

    expect(page.hasMore).toBe(true);
    expect(page.items[0]).toEqual({
      time: '2026-12-10T00:01:57Z',
      major: 'Alarm',
      minor: 'motionStart',
      channel: 1,
      userName: null,
      ipAddress: '192.0.2.20',
    });
    expect(page.items[1]).toMatchObject({
      major: 'Operation',
      minor: 'remoteLogin',
      channel: null,
    });
  });

  it('reports no more pages when a short page comes back', () => {
    const page = parseLogSearch(
      logDocument('MORE', [
        { metaId: 'log.hikvision.com/Alarm/motionStart/1', time: '2026-12-10T00:01:57Z' },
      ]),
      LOG_PAGE_SIZE,
    );
    expect(page.hasMore).toBe(false);
  });

  it('turns a device error document into a parse error', () => {
    expect(() =>
      parseLogSearch(
        { ResponseStatus: { statusCode: '6', statusString: 'Invalid XML Content' } },
        LOG_PAGE_SIZE,
      ),
    ).toThrow(IsapiParseError);
  });

  it('reads readable minor labels and meta paths', () => {
    expect(parseMetaId('log.hikvision.com/Infomation/hddInfo')).toEqual({
      major: 'Infomation',
      minor: 'hddInfo',
      channel: null,
    });
    expect(minorLabel('runStatusInfo')).toBe('Run status info');
    expect(minorLabel('ipcDisconnect')).toBe('IPC disconnect');
    expect(minorLabel('devicePowerOn')).toBe('Device power on');
  });

  it('pages the device for an export and stops on a short page', async () => {
    const client = new FakeLogClient(logEntries(LOG_PAGE_SIZE + 3));

    const service = new DeviceLogService({ client });
    const result = await service.readAll({
      start: '2026-12-10T00:00:00',
      end: '2026-12-11T00:00:00',
    });

    expect(result.items).toHaveLength(LOG_PAGE_SIZE + 3);
    expect(result.truncated).toBe(false);
    expect(result.items[0]?.time).toBe('2026-12-10T00:52:00Z');
    expect(result.items.at(-1)?.time).toBe('2026-12-10T00:00:00Z');
    expect(
      client.posts.some((post) =>
        post.body.includes('<searchResultPostion>50</searchResultPostion>'),
      ),
    ).toBe(true);
  });

  it('returns pages most recent first', async () => {
    const service = new DeviceLogService({ client: new FakeLogClient(logEntries(5)) });
    const range = { start: '2026-12-10T00:00:00', end: '2026-12-10T23:59:59' };

    const first = await service.search({ ...range, offset: 0, limit: 2 });
    expect(first.items.map((item) => item.time)).toEqual([
      '2026-12-10T00:04:00Z',
      '2026-12-10T00:03:00Z',
    ]);
    expect(first.hasMore).toBe(true);

    const last = await service.search({ ...range, offset: 4, limit: 2 });
    expect(last.items.map((item) => item.time)).toEqual(['2026-12-10T00:00:00Z']);
    expect(last.hasMore).toBe(false);

    const beyond = await service.search({ ...range, offset: 5, limit: 2 });
    expect(beyond.items).toEqual([]);
    expect(beyond.hasMore).toBe(false);
  });

  it('exports the newest rows when the range exceeds the cap', async () => {
    const service = new DeviceLogService({ client: new FakeLogClient(logEntries(5)) });

    const result = await service.readAll(
      { start: '2026-12-10T00:00:00', end: '2026-12-10T23:59:59' },
      3,
    );

    expect(result.items.map((item) => item.time)).toEqual([
      '2026-12-10T00:04:00Z',
      '2026-12-10T00:03:00Z',
      '2026-12-10T00:02:00Z',
    ]);
    expect(result.truncated).toBe(true);
  });
});
