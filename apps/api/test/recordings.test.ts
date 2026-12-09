import { describe, expect, it, vi } from 'vitest';
import {
  MAX_SEARCH_RESULTS,
  RecordingsService,
  dailyDistributionBody,
  deviceTime,
  expandSearchWindow,
  parseDailyDistribution,
  parseSearchResult,
  recordingTrackId,
  searchBody,
  type RecordingClient,
} from '../src/isapi/recordings.js';
import {
  PlaybackError,
  PlaybackService,
  playbackSourceFor,
  redactRtsp,
} from '../src/lib/playback.js';
import { Go2RtcClient } from '../src/lib/go2rtc.js';
import { TEST_CONFIG, buildTestApp, login, loginWithCsrf } from './helpers.js';

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
  Buffer.alloc(200, 0),
  Buffer.from([0xff, 0xd9]),
]);

function dailyDocument(days: Array<{ id: number; record: boolean; recordType?: string }>): unknown {
  return {
    trackDailyDistribution: {
      dayList: {
        day: days.map((day) => ({
          id: String(day.id),
          dayOfMonth: String(day.id),
          record: String(day.record),
          ...(day.recordType ? { recordType: day.recordType } : {}),
        })),
      },
    },
  };
}

function searchDocument(
  status: 'OK' | 'MORE',
  matches: Array<{ uri: string; start: string; end: string; trackId?: number }>,
): unknown {
  return {
    CMSearchResult: {
      responseStatus: 'true',
      responseStatusStrg: status,
      numOfMatches: matches.length,
      matchList: {
        searchMatchItem: matches.map((match) => ({
          trackID: String(match.trackId ?? 101),
          timeSpan: { startTime: match.start, endTime: match.end },
          mediaSegmentDescriptor: {
            contentType: 'video',
            codecType: 'H.264-BP',
            playbackURI: match.uri,
          },
        })),
      },
    },
  };
}

class StubRecordingClient implements RecordingClient {
  readonly posts: Array<{ path: string; body: string }> = [];
  readonly responses: unknown[] = [];

  async get<T>(): Promise<T> {
    throw new Error('not used');
  }

  async post<T>(path: string, body: string): Promise<T> {
    this.posts.push({ path, body });
    const next = this.responses.shift();
    if (next === undefined) throw new Error('unexpected post');
    return next as T;
  }
}

const ITEM_A = {
  uri: 'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700511T234422Z&endtime=19700512T002221Z&name=00000000020000000&size=1019216112',
  start: '1970-05-11T23:44:22Z',
  end: '1970-05-12T00:22:21Z',
};

describe('recording search contracts', () => {
  it('builds the dailyDistribution body and parses record=false days', async () => {
    const client = new StubRecordingClient();
    client.responses.push(
      dailyDocument([
        { id: 10, record: false },
        { id: 11, record: true, recordType: 'time' },
        { id: 12, record: true, recordType: 'time' },
      ]),
    );
    const service = new RecordingsService({ client });

    const result = await service.days(1, 1970, 5);

    expect(result).toEqual({ days: [11, 12], recordType: 'time' });
    expect(client.posts[0]?.path).toBe('/ISAPI/ContentMgmt/record/tracks/101/dailyDistribution');
    expect(client.posts[0]?.body).toBe(dailyDistributionBody(1970, 5));
    expect(client.posts[0]?.body).toContain('<monthOfYear>05</monthOfYear>');
  });

  it('keeps the protocol searchResultPostion misspelling', () => {
    const body = searchBody({
      trackId: 101,
      start: '1970-05-11T00:00:00Z',
      end: '1970-05-13T23:59:59Z',
      cursor: 40,
    });
    expect(body).toContain('<searchResultPostion>40</searchResultPostion>');
    expect(body).not.toContain('searchResultPosition');
    expect(body).toContain('<trackID>101</trackID>');
    expect(body).toContain('<maxResults>40</maxResults>');
  });

  it('normalizes playback URIs, extracts name/size, and deduplicates', () => {
    const page = parseSearchResult(
      searchDocument('OK', [ITEM_A, { ...ITEM_A, start: '1970-05-11T23:44:22.123Z' }]),
      1,
    );
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({
      channel: 1,
      start: '1970-05-11T23:44:22Z',
      end: '1970-05-12T00:22:21Z',
      codec: 'H.264-BP',
      name: '00000000020000000',
      size: 1019216112,
    });

    const deduped = new Set(page.items.map((item) => item.playbackUri));
    expect(deduped.size).toBe(1);
  });

  it('walks MORE to OK with cursors 0/40, deduplicates, and caps results', async () => {
    const client = new StubRecordingClient();
    const second = {
      ...ITEM_A,
      uri: 'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700512T010000Z&endtime=19700512T020000Z&name=2&size=3',
      start: '1970-05-12T01:00:00Z',
      end: '1970-05-12T02:00:00Z',
    };
    client.responses.push(searchDocument('MORE', [ITEM_A]), searchDocument('OK', [ITEM_A, second]));
    const service = new RecordingsService({ client });

    const result = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');

    expect(result.items).toHaveLength(2);
    expect(client.posts).toHaveLength(2);
    expect(client.posts[0]?.body).toContain('<searchResultPostion>0</searchResultPostion>');
    expect(client.posts[1]?.body).toContain('<searchResultPostion>40</searchResultPostion>');
  });

  it('expands the search window by one day on each side for the wrong clock', async () => {
    expect(expandSearchWindow('1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z', 1)).toEqual({
      start: '1970-05-10T00:00:00Z',
      end: '1970-05-12T23:59:59Z',
    });

    const client = new StubRecordingClient();
    client.responses.push(searchDocument('OK', [ITEM_A]));
    const service = new RecordingsService({ client });
    const result = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');

    expect(result.window).toEqual({
      start: '1970-05-10T00:00:00Z',
      end: '1970-05-12T23:59:59Z',
    });
    expect(client.posts[0]?.body).toContain('<startTime>1970-05-10T00:00:00Z</startTime>');
    expect(client.posts[0]?.body).toContain('<endTime>1970-05-12T23:59:59Z</endTime>');
  });

  it('caches days and searches for 30 seconds', async () => {
    let now = 1_000_000;
    const client = new StubRecordingClient();
    client.responses.push(
      dailyDocument([{ id: 11, record: true }]),
      searchDocument('OK', [ITEM_A]),
    );
    const service = new RecordingsService({ client, now: () => now });

    await service.days(1, 1970, 5);
    await service.days(1, 1970, 5);
    expect(client.posts).toHaveLength(1);

    await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
    await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
    expect(client.posts).toHaveLength(2);

    now += 30_000;
    client.responses.push(searchDocument('OK', []));
    await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
    expect(client.posts).toHaveLength(3);
  });

  it('caps a runaway MORE loop at 2,000 results', async () => {
    const client = new StubRecordingClient();
    for (let page = 0; page < 60; page += 1) {
      client.responses.push(
        searchDocument(
          'MORE',
          Array.from({ length: 40 }, (_, index) => ({
            ...ITEM_A,
            uri: `${ITEM_A.uri}&page=${page}&index=${index}`,
          })),
        ),
      );
    }
    const service = new RecordingsService({ client });
    const result = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');

    expect(result.items).toHaveLength(MAX_SEARCH_RESULTS);
    expect(client.posts).toHaveLength(MAX_SEARCH_RESULTS / 40);
  });

  it('returns typed parse failures for device error documents', () => {
    expect(() => parseDailyDistribution({ ResponseStatus: { statusCode: '4' } })).toThrow();
    expect(() => parseSearchResult({ ResponseStatus: { statusCode: '4' } }, 1)).toThrow();
  });

  it('formats device times without milliseconds', () => {
    expect(deviceTime('1970-05-11T23:44:22Z')).toBe('19700511T234422Z');
    expect(deviceTime(Date.parse('1970-05-11T23:44:22Z'))).toBe('19700511T234422Z');
    expect(recordingTrackId(2)).toBe(201);
  });
});

describe('playback source registration', () => {
  function fakeGo2Rtc(initial: string[] = []): {
    client: Go2RtcClient;
    streams: Map<string, string>;
  } {
    const streams = new Map(initial.map((name) => [name, 'rtsp://old']));
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/streams' && method === 'GET') {
        return new Response(
          JSON.stringify(
            Object.fromEntries([...streams.keys()].map((name) => [name, { producers: [] }])),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/streams' && method === 'PUT') {
        streams.set(url.searchParams.get('name')!, url.searchParams.get('src')!);
        return new Response(null, { status: 200 });
      }
      if (url.pathname === '/api/streams' && method === 'DELETE') {
        streams.delete(url.searchParams.get('src')!);
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    return { client: new Go2RtcClient({ url: 'http://go2rtc:1984', fetchImpl }), streams };
  }

  it('injects credentials and preserves name/size from the device URI', () => {
    const source = playbackSourceFor(
      { ...TEST_CONFIG, NVR_USER: 'operator', NVR_PASS: 'p@ss word' },
      {
        channel: 1,
        start: '1970-05-11T23:45:00Z',
        end: '1970-05-12T00:22:21Z',
        playbackUri: ITEM_A.uri,
      },
    );

    expect(source).toContain('rtsp://operator:p%40ss%20word@192.0.2.10:554');
    expect(source).toContain('/Streaming/tracks/101/');
    expect(source).toContain('starttime=19700511T234500Z');
    expect(source).toContain('endtime=19700512T002221Z');
    expect(source).toContain('name=00000000020000000');
    expect(source).toContain('size=1019216112');
  });

  it('rejects playback URIs for another host', () => {
    expect(() =>
      playbackSourceFor(TEST_CONFIG, {
        channel: 1,
        start: '1970-05-11T23:45:00Z',
        end: '1970-05-12T00:22:21Z',
        playbackUri: 'rtsp://evil.example/Streaming/tracks/101/',
      }),
    ).toThrow(PlaybackError);
  });

  it('redacts RTSP credentials from messages', () => {
    expect(redactRtsp('rtsp://admin:test-password@192.0.2.10:554/x')).toBe(
      'rtsp://***@192.0.2.10:554/x',
    );
  });

  it('registers a pb_ source, replaces an older channel source, and stops it', async () => {
    const fake = fakeGo2Rtc(['pb_1_100', 'ch1_main']);
    const service = new PlaybackService({
      go2rtc: fake.client,
      config: TEST_CONFIG,
      now: () => 1_700_000_000_000,
    });

    const session = await service.start({
      channel: 1,
      start: '1970-05-11T23:44:22Z',
      end: '1970-05-12T00:22:21Z',
      playbackUri: ITEM_A.uri,
    });

    expect(session.stream).toBe('pb_1_11317462');
    expect(fake.streams.has(session.stream)).toBe(true);
    expect(fake.streams.has('pb_1_100')).toBe(false);
    expect(fake.streams.has('ch1_main')).toBe(true);
    expect(fake.streams.get(session.stream)).toContain(TEST_CONFIG.NVR_PASS);

    await service.stop(session.stream);
    expect(fake.streams.has(session.stream)).toBe(false);
  });

  it('reuses the same stream name when the same segment is opened again', async () => {
    const fake = fakeGo2Rtc();
    const service = new PlaybackService({ go2rtc: fake.client, config: TEST_CONFIG });

    const request = {
      channel: 1,
      start: '1970-05-11T23:44:22Z',
      end: '1970-05-12T00:22:21Z',
    };
    const first = await service.start(request);
    // A page reload starts the same segment at the same second, so the derived
    // stream name collides with the session it is replacing.
    const second = await service.start(request);

    expect(second.stream).toBe(first.stream);
    expect(fake.streams.has(second.stream)).toBe(true);
    await service.stopAll();
  });

  it('allows one playback source at a time', async () => {
    const fake = fakeGo2Rtc();
    const service = new PlaybackService({ go2rtc: fake.client, config: TEST_CONFIG });

    await service.start({
      channel: 1,
      start: '1970-05-11T23:44:22Z',
      end: '1970-05-12T00:22:21Z',
    });

    await expect(
      service.start({
        channel: 2,
        start: '1970-05-11T23:44:22Z',
        end: '1970-05-12T00:22:21Z',
      }),
    ).rejects.toMatchObject({ code: 'capacity_reached' });

    await service.stopAll();
  });

  it('serves the recording days/search routes and a JPEG snapshot', async () => {
    const client = new StubRecordingClient();
    client.responses.push(dailyDocument([{ id: 11, record: true }]));
    const recordings = new RecordingsService({ client });
    const frameExtractor = { extract: vi.fn(async () => JPEG) };
    const built = buildTestApp({
      recordings,
      frameExtractor,
      authenticate: async () => true,
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const days = await built.app.inject({
      method: 'GET',
      url: '/api/recordings/days?channel=1&year=1970&month=5',
      cookies: { sid },
    });
    expect(days.statusCode).toBe(200);
    expect(days.json()).toEqual({ days: [11], recordType: 'time' });

    const snapshot = await built.app.inject({
      method: 'GET',
      url: '/api/recordings/snapshot?channel=1&at=1970-05-11T23:44:22Z',
      cookies: { sid },
    });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.headers['content-type']).toBe('image/jpeg');
    expect(snapshot.rawPayload.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(frameExtractor.extract).toHaveBeenCalledOnce();
    expect(snapshot.body).not.toContain(TEST_CONFIG.NVR_PASS);
    await built.app.close();
  });

  it('registers and stops a playback source through the API without leaking credentials', async () => {
    const fake = fakeGo2Rtc();
    const playback = new PlaybackService({ go2rtc: fake.client, config: TEST_CONFIG });
    const built = buildTestApp({ playbackService: playback, authenticate: async () => true });
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(built.app);

    const started = await built.app.inject({
      method: 'POST',
      url: '/api/playback',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: {
        channel: 1,
        start: '1970-05-11T23:44:22Z',
        end: '1970-05-12T00:22:21Z',
      },
    });
    expect(started.statusCode).toBe(200);
    expect(started.json()).toMatchObject({ stream: 'pb_1_11317462', channel: 1 });
    expect(started.body).not.toContain(TEST_CONFIG.NVR_PASS);
    expect(started.body).not.toContain('rtsp://');

    const stopped = await built.app.inject({
      method: 'DELETE',
      url: '/api/playback/pb_1_11317462',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
    });
    expect(stopped.statusCode).toBe(204);
    expect(fake.streams.has('pb_1_11317462')).toBe(false);
    await built.app.close();
  });
});
