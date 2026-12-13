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
import type { ExportQueue } from '../src/jobs/export-queue.js';
import {
  PlaybackError,
  PlaybackService,
  devicePlaybackUriFor,
  isRecordedAuthFailure,
  isRecordedOpenRetryable,
  isRecordedSlotBusy,
  playbackSourceFor,
  redactRtsp,
} from '../src/lib/playback.js';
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

  it('evicts the earliest-expiry entry when the cache is full', async () => {
    const itemB = {
      ...ITEM_A,
      uri: 'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700512T010000Z&endtime=19700512T020000Z&name=2&size=3',
      start: '1970-05-12T01:00:00Z',
      end: '1970-05-12T02:00:00Z',
    };
    const itemC = {
      ...ITEM_A,
      uri: 'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700513T010000Z&endtime=19700513T020000Z&name=3&size=4',
      start: '1970-05-13T01:00:00Z',
      end: '1970-05-13T02:00:00Z',
    };
    const windowA: [number, string, string] = [1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z'];
    const windowB: [number, string, string] = [1, '1970-05-12T00:00:00Z', '1970-05-12T23:59:59Z'];
    const windowC: [number, string, string] = [1, '1970-05-13T00:00:00Z', '1970-05-13T23:59:59Z'];
    const client = new StubRecordingClient();
    client.responses.push(
      searchDocument('OK', [ITEM_A]),
      searchDocument('OK', [itemB]),
      searchDocument('OK', [itemC]),
    );
    let now = 1_000_000;
    const service = new RecordingsService({ client, cacheMaxEntries: 2, now: () => now });

    const resultA = await service.search(...windowA);
    now += 1;
    const resultB = await service.search(...windowB);
    now += 1;
    const resultC = await service.search(...windowC);

    expect(resultA.items.map((item) => item.playbackUri)).toEqual([ITEM_A.uri]);
    expect(resultB.items.map((item) => item.playbackUri)).toEqual([itemB.uri]);
    expect(resultC.items.map((item) => item.playbackUri)).toEqual([itemC.uri]);
    expect(client.posts).toHaveLength(3);

    // B and C survived; A was evicted by C's write and must be re-fetched.
    expect((await service.search(...windowB)).items[0]?.playbackUri).toBe(itemB.uri);
    expect((await service.search(...windowC)).items[0]?.playbackUri).toBe(itemC.uri);
    expect(client.posts).toHaveLength(3);

    client.responses.push(searchDocument('OK', []));
    const refetchedA = await service.search(...windowA);
    expect(client.posts).toHaveLength(4);
    expect(refetchedA.items).toEqual([]);
  });

  it('sweeps expired entries on the next write', async () => {
    let now = 1_000_000;
    const client = new StubRecordingClient();
    client.responses.push(searchDocument('OK', [ITEM_A]));
    const service = new RecordingsService({ client, now: () => now });

    await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
    expect(client.posts).toHaveLength(1);

    // At A's TTL, writing B must sweep A rather than leave it in the map.
    now += 30_000;
    client.responses.push(searchDocument('OK', []));
    await service.search(1, '1970-05-12T00:00:00Z', '1970-05-12T23:59:59Z');
    expect(client.posts).toHaveLength(2);

    // Rewinding into A's original TTL proves A was removed on B's write:
    // a merely expired-but-retained entry would be served from cache here.
    now = 1_001_000;
    client.responses.push(searchDocument('OK', []));
    const refetchedA = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
    expect(client.posts).toHaveLength(3);
    expect(refetchedA.items).toEqual([]);
  });

  it('does not cache when cacheMaxEntries is 0 or negative', async () => {
    for (const cacheMaxEntries of [0, -1]) {
      const client = new StubRecordingClient();
      client.responses.push(searchDocument('OK', [ITEM_A]));
      const service = new RecordingsService({ client, cacheMaxEntries });

      const first = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
      expect(first.items.map((item) => item.playbackUri)).toEqual([ITEM_A.uri]);
      expect(client.posts).toHaveLength(1);

      client.responses.push(searchDocument('OK', []));
      const second = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
      expect(client.posts).toHaveLength(2);
      expect(second.items).toEqual([]);
    }
  });

  it('falls back to the default cap for a non-finite cacheMaxEntries', async () => {
    for (const cacheMaxEntries of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const client = new StubRecordingClient();
      const service = new RecordingsService({ client, cacheMaxEntries });

      for (let channel = 1; channel <= 65; channel += 1) {
        client.responses.push(searchDocument('OK', []));
        await service.search(channel, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
      }
      expect(client.posts).toHaveLength(65);

      // The 65th write evicted the first under the default cap of 64.
      await service.search(65, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
      expect(client.posts).toHaveLength(65);

      client.responses.push(searchDocument('OK', []));
      await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
      expect(client.posts).toHaveLength(66);
    }
  });

  it('invalidate() empties a filled cache', async () => {
    const client = new StubRecordingClient();
    client.responses.push(
      searchDocument('OK', [ITEM_A]),
      dailyDocument([{ id: 11, record: true }]),
    );
    const service = new RecordingsService({ client });

    await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
    await service.days(1, 1970, 5);
    await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
    await service.days(1, 1970, 5);
    expect(client.posts).toHaveLength(2);

    service.invalidate();

    client.responses.push(searchDocument('OK', []), dailyDocument([]));
    const search = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');
    const days = await service.days(1, 1970, 5);
    expect(client.posts).toHaveLength(4);
    expect(search.items).toEqual([]);
    expect(days.days).toEqual([]);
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

  it('annotates items corrupt from the checker: true stays true, false stays false', async () => {
    const second = {
      ...ITEM_A,
      uri: 'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700512T010000Z&endtime=19700512T020000Z&name=2&size=3',
      start: '1970-05-12T01:00:00Z',
      end: '1970-05-12T02:00:00Z',
    };
    const client = new StubRecordingClient();
    client.responses.push(searchDocument('OK', [ITEM_A, second]));
    const corruptChecker = vi.fn(async ({ start }: { channel: number; start: string }) =>
      start === ITEM_A.start ? true : false,
    );
    const service = new RecordingsService({ client, corruptChecker });

    const result = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');

    expect(result.items[0]?.corrupt).toBe(true);
    expect(result.items[1]?.corrupt).toBe(false);
    expect(corruptChecker).toHaveBeenCalledWith({ channel: 1, start: ITEM_A.start });
    expect(corruptChecker).toHaveBeenCalledWith({ channel: 1, start: second.start });
  });

  it('leaves corrupt absent for an item whose checker rejects and still annotates others', async () => {
    const second = {
      ...ITEM_A,
      uri: 'rtsp://192.0.2.10/Streaming/tracks/101/?starttime=19700512T010000Z&endtime=19700512T020000Z&name=2&size=3',
      start: '1970-05-12T01:00:00Z',
      end: '1970-05-12T02:00:00Z',
    };
    const client = new StubRecordingClient();
    client.responses.push(searchDocument('OK', [ITEM_A, second]));
    const corruptChecker = vi.fn(async ({ start }: { channel: number; start: string }) => {
      if (start === ITEM_A.start) throw new Error('checker failed');
      return true;
    });
    const service = new RecordingsService({ client, corruptChecker });

    const result = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');

    expect(result.items).toHaveLength(2);
    expect(result.items[0]?.corrupt).toBeUndefined();
    expect(result.items[0]).not.toHaveProperty('corrupt');
    expect(result.items[1]?.corrupt).toBe(true);
  });

  it('leaves corrupt absent when no checker is wired', async () => {
    const client = new StubRecordingClient();
    client.responses.push(searchDocument('OK', [ITEM_A]));
    const service = new RecordingsService({ client });

    const result = await service.search(1, '1970-05-11T00:00:00Z', '1970-05-11T23:59:59Z');

    expect(result.items[0]?.corrupt).toBeUndefined();
    expect(result.items[0]).not.toHaveProperty('corrupt');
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

describe('playback session registration', () => {
  it('injects credentials and drops name/size for RTSP; the download URI keeps them', () => {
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
    // name+size together draw a 401 from recorded RTSP on this firmware.
    expect(source).not.toContain('name=');
    expect(source).not.toContain('size=');

    const downloadUri = devicePlaybackUriFor(TEST_CONFIG, {
      channel: 1,
      start: '1970-05-11T23:45:00Z',
      end: '1970-05-12T00:22:21Z',
      playbackUri: ITEM_A.uri,
    });
    expect(downloadUri).toContain('name=00000000020000000');
    expect(downloadUri).toContain('size=1019216112');
    expect(downloadUri).not.toContain('@');
  });

  it('uses the requested start for RTSP but segmentStart for the download form', () => {
    const input = {
      channel: 1,
      start: '1970-05-11T23:50:00Z',
      end: '1970-05-12T00:22:21Z',
      segmentStart: '1970-05-11T23:45:00Z',
      playbackUri: ITEM_A.uri,
    };

    const source = playbackSourceFor(TEST_CONFIG, input);
    // RTSP seeks to the requested start; substituting the segment start here
    // would restart every seek at the segment head.
    expect(source).toContain('starttime=19700511T235000Z');
    expect(source).not.toContain('name=');
    expect(source).not.toContain('size=');

    const downloadUri = devicePlaybackUriFor(TEST_CONFIG, input);
    expect(downloadUri).toContain('starttime=19700511T234500Z');
    expect(downloadUri).toContain('name=00000000020000000');
    expect(downloadUri).toContain('size=1019216112');
  });

  it('widens tiny RTSP windows below the device minimum, but leaves downloads exact', () => {
    const input = {
      channel: 1,
      start: '1970-05-11T23:45:00Z',
      end: '1970-05-11T23:45:05Z',
      playbackUri: ITEM_A.uri,
    };
    // Verified live: the device never answers a 5 s RTSP range (hangs until
    // the client times out), while a 185 s range answers in seconds.
    expect(playbackSourceFor(TEST_CONFIG, input)).toContain('endtime=19700511T235000Z');
    expect(devicePlaybackUriFor(TEST_CONFIG, input)).toContain('endtime=19700511T234505Z');
  });

  it('rejects playback URIs with credentials or a foreign RTSP port', () => {
    const base = {
      channel: 1,
      start: '1970-05-11T23:45:00Z',
      end: '1970-05-12T00:22:21Z',
    };
    expect(() =>
      playbackSourceFor(TEST_CONFIG, {
        ...base,
        playbackUri: 'rtsp://admin:test-password@192.0.2.10/Streaming/tracks/101/',
      }),
    ).toThrow(/credentials/);
    expect(() =>
      playbackSourceFor(TEST_CONFIG, {
        ...base,
        playbackUri: 'rtsp://192.0.2.10:8554/Streaming/tracks/101/',
      }),
    ).toThrow(/port/);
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

  it('recognizes the slot-busy shapes real ffmpeg versions print, and only those', () => {
    // ffmpeg 7.1.6 on the reference device (verified in the container log):
    expect(
      isRecordedSlotBusy(
        'Error opening input files: Server returned 4XX Client Error, but not one of 40{0,1,3,4}',
      ),
    ).toBe(true);
    expect(isRecordedSlotBusy('method DESCRIBE failed: 453 Not Enough Bandwidth')).toBe(true);
    expect(isRecordedSlotBusy('Server returned 453 Not Enough Bandwidth')).toBe(true);
    // Not slot-busy: auth failures, bare counters, and lookalikes. A bare
    // generic 4XX rendering covers every 4xx verdict, so it must not match
    // without the exact `453` shape after it.
    expect(isRecordedSlotBusy('Server returned 401 Unauthorized (authorization failed)')).toBe(
      false,
    );
    expect(isRecordedSlotBusy('frame= 1453 fps= 25 time=00:00:58.12')).toBe(false);
    expect(isRecordedSlotBusy('Connection refused')).toBe(false);
    expect(isRecordedSlotBusy('Server returned 4XX Client Error')).toBe(false);
    expect(
      isRecordedSlotBusy('Server returned 4XX Client Error, but not one of 401, 403, 404'),
    ).toBe(false);
    expect(isRecordedSlotBusy('Server returned 404 Not Found')).toBe(false);
    expect(isRecordedSlotBusy('Server returned 453 Service Unavailable')).toBe(false);
    expect(isRecordedSlotBusy('453 DESCRIBE rejected by device')).toBe(true);
  });

  it('retries a timeout-killed open that surfaces only as a header error', () => {
    // Live shape (2026-12-11): the device accepted TCP and sent nothing for
    // the 30 s `-timeout`; retained stderr holds only the downstream mp4
    // header failure — no timeout wording. The old `\b401\b` auth pattern
    // also had to not trip on 401-like digits inside the echoed RTSP URL.
    const timeoutKill = [
      "Opening 'rtsp://admin:***@192.0.2.10:554/Streaming/tracks/101/?starttime=20261211T104401Z&endtime=20261211T154401Z' for reading",
      '[mp4 @ 0x55f401abc2] dimensions not set',
      '[out#0/mp4 @ 0x55f402def0] Could not write header (incorrect codec parameters ?): Invalid argument',
    ].join('\n');
    expect(isRecordedAuthFailure(timeoutKill)).toBe(false);
    expect(isRecordedOpenRetryable(timeoutKill)).toBe(true);
    // A standalone 401-valued URL parameter is not an HTTP status either.
    expect(
      isRecordedAuthFailure(
        "Opening 'rtsp://192.0.2.10/Streaming/tracks/101/?size=401&name=0001' for reading",
      ),
    ).toBe(false);
    // Hang-shaped and unknown pre-output shapes keep retrying by default.
    expect(isRecordedOpenRetryable('[rtsp @ 0x123] rtsp timeout')).toBe(true);
    expect(isRecordedOpenRetryable('Error opening input: device refused')).toBe(true);
    expect(isRecordedOpenRetryable('')).toBe(true);
  });

  it('fails fast only on positively classified auth failures', () => {
    expect(isRecordedAuthFailure('Server returned 401 Unauthorized')).toBe(true);
    expect(isRecordedAuthFailure('RTSP 401')).toBe(true);
    expect(isRecordedAuthFailure('method DESCRIBE failed: 401')).toBe(true);
    expect(isRecordedOpenRetryable('Server returned 401 Unauthorized (authorization failed)')).toBe(
      false,
    );
    expect(isRecordedOpenRetryable('[rtsp @ 0x123] RTSP 401; timed out')).toBe(false);
    // The ffmpeg 453 rendering lists 401 as an exception; it stays slot-busy.
    const slotBusy453 = 'Server returned 4XX Client Error, but not one of 401, 403, 404';
    expect(isRecordedAuthFailure(slotBusy453)).toBe(false);
    expect(isRecordedOpenRetryable(slotBusy453)).toBe(true);
  });

  it('redacts RTSP credentials from messages', () => {
    expect(redactRtsp('rtsp://admin:test-password@192.0.2.10:554/x')).toBe(
      'rtsp://***@192.0.2.10:554/x',
    );
  });

  it('replaces an older session on the same channel and stops it', async () => {
    const service = new PlaybackService({
      config: TEST_CONFIG,
      now: () => 1_700_000_000_000,
    });

    const first = await service.start({
      channel: 1,
      start: '1970-05-11T23:44:22Z',
      end: '1970-05-12T00:22:21Z',
      playbackUri: ITEM_A.uri,
    });
    expect(first.stream).toBe('pb_1_11317462');

    // A second seek on channel 1 replaces the first even though one playback
    // slot is allowed: the old session is dropped before the capacity check.
    const second = await service.start({
      channel: 1,
      start: '1970-05-11T23:50:00Z',
      end: '1970-05-12T00:22:21Z',
      playbackUri: ITEM_A.uri,
    });
    expect(second.stream).not.toBe(first.stream);
    expect(service.requestFor(first.stream)).toBeNull();
    expect(service.requestFor(second.stream)).not.toBeNull();

    await service.stop(second.stream);
    expect(service.requestFor(second.stream)).toBeNull();
  });

  it('reuses the same stream name when the same segment is opened again', async () => {
    const service = new PlaybackService({ config: TEST_CONFIG });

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
    expect(service.requestFor(second.stream)).not.toBeNull();
    await service.stopAll();
  });

  it('allows one playback session at a time', async () => {
    const service = new PlaybackService({ config: TEST_CONFIG });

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

  it('fails a snapshot honestly while playback holds the recorded slot, without cancelling previews', async () => {
    const { ThumbnailIndexService } = await import('../src/jobs/thumbnail-index.js');
    const cancelSpy = vi.spyOn(ThumbnailIndexService.prototype, 'cancel');
    try {
      const frameExtractor = { extract: vi.fn(async () => JPEG) };
      const busyPlaybackMedia = {
        open: vi.fn(async () => {
          throw new Error('not used');
        }),
        cancelAll: vi.fn(),
        isActive: () => true,
        isBusy: () => true,
        isStreaming: () => true,
      };
      const built = buildTestApp({
        frameExtractor,
        playbackMedia: busyPlaybackMedia,
        authenticate: async () => true,
      });
      const { sid } = await login(built.app);
      if (!sid) throw new Error('login failed');

      const snapshot = await built.app.inject({
        method: 'GET',
        url: '/api/recordings/snapshot?channel=1&at=1970-05-11T23:44:22Z',
        cookies: { sid },
      });
      expect(snapshot.statusCode).toBe(502);
      expect(snapshot.json()).toEqual({ error: 'snapshot_unavailable' });
      // Tier 2 never opens against tier 1, and the thumbnail pass (not the
      // slot holder) is not cancelled for a snapshot that cannot run.
      expect(frameExtractor.extract).not.toHaveBeenCalled();
      expect(cancelSpy).not.toHaveBeenCalled();
      await built.app.close();
    } finally {
      cancelSpy.mockRestore();
    }
  });

  it('serves a snapshot while an export is running, without cancelling previews', async () => {
    const { ThumbnailIndexService } = await import('../src/jobs/thumbnail-index.js');
    const cancelSpy = vi.spyOn(ThumbnailIndexService.prototype, 'cancel');
    try {
      const frameExtractor = { extract: vi.fn(async () => JPEG) };
      // IMKH exports do not hold the recorded slot: backgroundBusy is true
      // (so the route skips the thumbnail cancel), but slotBusy stays false
      // (so the extractor still runs).
      const runningExportQueue = {
        isRunning: () => true,
        list: () => [],
        cancelAll: vi.fn(),
      } as unknown as ExportQueue;
      const built = buildTestApp({
        frameExtractor,
        exportQueue: runningExportQueue,
        authenticate: async () => true,
      });
      const { sid } = await login(built.app);
      if (!sid) throw new Error('login failed');

      const snapshot = await built.app.inject({
        method: 'GET',
        url: '/api/recordings/snapshot?channel=1&at=1970-05-11T23:44:22Z',
        cookies: { sid },
      });
      expect(snapshot.statusCode).toBe(200);
      expect(snapshot.headers['content-type']).toBe('image/jpeg');
      expect(snapshot.rawPayload.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(frameExtractor.extract).toHaveBeenCalledOnce();
      expect(cancelSpy).not.toHaveBeenCalled();
      await built.app.close();
    } finally {
      cancelSpy.mockRestore();
    }
  });

  it('opens and stops a playback session through the API without leaking credentials', async () => {
    const playback = new PlaybackService({ config: TEST_CONFIG });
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
    expect(playback.requestFor('pb_1_11317462')).toBeNull();
    await built.app.close();
  });
});
