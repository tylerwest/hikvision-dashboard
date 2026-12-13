import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ENDPOINTS } from '../src/isapi/endpoints.js';
import type { BinaryResponse } from '../src/isapi/client.js';
import {
  ChannelService,
  parseDeviceChannels,
  toChannelInfo,
  toPublicChannel,
  type LiveClient,
} from '../src/lib/channels.js';
import { Go2RtcClient, Go2RtcError, rtspUrl } from '../src/lib/go2rtc.js';
import { desiredStreams } from '../src/lib/live.js';
import { TEST_CONFIG, buildTestApp, login } from './helpers.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function deviceDocuments(): Record<string, unknown> {
  return {
    [ENDPOINTS.channelsStatus]: {
      InputProxyChannelStatusList: {
        InputProxyChannelStatus: [
          {
            id: '1',
            online: 'true',
            sourceInputPortDescriptor: { ipAddress: '192.0.2.6' },
            streamingProxyChannelIdList: { streamingProxyChannelId: ['101', '102'] },
          },
          {
            id: '2',
            online: 'true',
            sourceInputPortDescriptor: { ipAddress: '192.0.2.3' },
            streamingProxyChannelIdList: { streamingProxyChannelId: ['201', '202'] },
          },
          {
            id: '3',
            online: 'false',
            sourceInputPortDescriptor: { ipAddress: '192.0.2.4' },
            streamingProxyChannelIdList: {},
          },
          {
            id: '4',
            online: 'false',
            sourceInputPortDescriptor: { ipAddress: '192.0.2.5' },
            streamingProxyChannelIdList: {},
          },
        ],
      },
    },
    [ENDPOINTS.channels]: {
      InputProxyChannelList: {
        InputProxyChannel: [
          { id: '1', name: 'Front Door' },
          { id: '2', name: 'Back Door' },
          { id: '3', name: 'Driveway' },
          { id: '4', name: 'Garage' },
        ],
      },
    },
  };
}

class StubClient implements LiveClient {
  readonly calls: string[] = [];
  readonly binaryCalls: string[] = [];

  constructor(
    private readonly documents: Record<string, unknown>,
    private readonly binaryFactory: (path: string) => BinaryResponse = () => ({
      stream: Readable.from([JPEG]),
      contentType: 'image/jpeg',
    }),
  ) {}

  async get<T>(path: string): Promise<T> {
    this.calls.push(path);
    if (!(path in this.documents)) throw new Error(`unexpected path: ${path}`);
    return this.documents[path] as T;
  }

  async getBinary(path: string): Promise<BinaryResponse> {
    this.binaryCalls.push(path);
    return this.binaryFactory(path);
  }
}

const config = TEST_CONFIG;

describe('ChannelService', () => {
  it('maps proxy channels to public stream names and keeps credentials internal', async () => {
    const client = new StubClient(deviceDocuments());
    const channels = await new ChannelService(client).list();

    expect(channels).toEqual([
      {
        id: 1,
        name: 'Front Door',
        online: true,
        sourceIp: '192.0.2.6',
        streamIds: [101, 102],
        streams: { main: 'ch1_main', sub: 'ch1_sub' },
        streamParams: { main: null, sub: null },
        snapshotUrl: '/api/channels/1/snapshot',
      },
      {
        id: 2,
        name: 'Back Door',
        online: true,
        sourceIp: '192.0.2.3',
        streamIds: [201, 202],
        streams: { main: 'ch2_main', sub: 'ch2_sub' },
        streamParams: { main: null, sub: null },
        snapshotUrl: '/api/channels/2/snapshot',
      },
      {
        id: 3,
        name: 'Driveway',
        online: false,
        sourceIp: '192.0.2.4',
        streamIds: [],
        streams: { main: null, sub: null },
        streamParams: { main: null, sub: null },
        snapshotUrl: '/api/channels/3/snapshot',
      },
      {
        id: 4,
        name: 'Garage',
        online: false,
        sourceIp: '192.0.2.5',
        streamIds: [],
        streams: { main: null, sub: null },
        streamParams: { main: null, sub: null },
        snapshotUrl: '/api/channels/4/snapshot',
      },
    ]);

    const publicChannel = toPublicChannel(channels[0]!);
    expect(publicChannel).not.toHaveProperty('streamIds');
    expect(JSON.stringify(publicChannel)).not.toContain('101');
    expect(client.calls).toEqual([ENDPOINTS.channelsStatus, ENDPOINTS.channels]);
  });

  it('caches metadata for 10 seconds and coalesces concurrent fetches', async () => {
    const client = new StubClient(deviceDocuments());
    let now = 1_000_000;
    const service = new ChannelService(client, { now: () => now });

    const [first, concurrent] = await Promise.all([service.list(), service.list()]);
    expect(first).toBe(concurrent);
    expect(client.calls).toHaveLength(2);

    now += 9_999;
    await service.list();
    expect(client.calls).toHaveLength(2);

    now += 1;
    await service.list();
    expect(client.calls).toHaveLength(4);
  });

  it('falls back to a stable channel name when the device omits one', () => {
    const parsed = parseDeviceChannels(
      { InputProxyChannelStatusList: { InputProxyChannelStatus: { id: '7', online: 'true' } } },
      {},
    );

    expect(parsed).toEqual([
      { id: 7, name: 'Camera 7', online: true, sourceIp: null, streamIds: [] },
    ]);
  });

  it('does not advertise a stream name without a device stream ID', () => {
    const channel = toChannelInfo({
      id: 7,
      name: 'Camera 7',
      online: true,
      sourceIp: null,
      streamIds: [],
    });

    expect(channel.streams).toEqual({ main: null, sub: null });
    expect(channel.streamParams).toEqual({ main: null, sub: null });
  });
});

describe('channel and stream routes', () => {
  async function authedApp() {
    const client = new StubClient(deviceDocuments());
    const channelService = new ChannelService(client);
    const built = buildTestApp({
      client,
      channelService,
      authenticate: async () => true,
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');
    return { ...built, client, channelService, sid };
  }

  it('returns every channel without device stream IDs', async () => {
    const { app, sid, client } = await authedApp();

    const response = await app.inject({
      method: 'GET',
      url: '/api/channels',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, max-age=5');
    const body = response.json() as Array<Record<string, unknown>>;
    expect(body).toHaveLength(4);
    expect(body[0]).toEqual({
      id: 1,
      name: 'Front Door',
      online: true,
      sourceIp: '192.0.2.6',
      streams: { main: 'ch1_main', sub: 'ch1_sub' },
      streamParams: { main: null, sub: null },
      snapshotUrl: '/api/channels/1/snapshot',
    });
    expect(body[2]).toMatchObject({ id: 3, online: false, streams: { main: null, sub: null } });
    expect(response.body).not.toContain('101');
    expect(response.body).not.toContain(config.NVR_PASS);
    expect(client.calls.length).toBeGreaterThan(0);
    await app.close();
  });

  it('re-reads the device when ?refresh=1 bypasses the describe cache', async () => {
    const { app, sid, client } = await authedApp();

    const first = await app.inject({ method: 'GET', url: '/api/channels', cookies: { sid } });
    expect(first.statusCode).toBe(200);
    const callsAfterFirst = client.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    const cached = await app.inject({ method: 'GET', url: '/api/channels', cookies: { sid } });
    expect(cached.statusCode).toBe(200);
    expect(client.calls).toHaveLength(callsAfterFirst);

    const refreshed = await app.inject({
      method: 'GET',
      url: '/api/channels?refresh=1',
      cookies: { sid },
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json()).toEqual(first.json());
    expect(client.calls.length).toBeGreaterThan(callsAfterFirst);
    await app.close();
  });

  it('exposes the go2rtc public base and the v1.9 endpoint paths', async () => {
    const { app, sid } = await authedApp();

    const response = await app.inject({
      method: 'GET',
      url: '/api/streams',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, max-age=60');
    expect(response.json()).toEqual({
      publicBase: 'http://localhost:1984',
      whepPath: '/api/webrtc',
      msePath: '/api/stream.mp4',
      hlsPath: '/api/stream.m3u8',
    });
    expect(response.body).not.toContain(config.NVR_USER);
    expect(response.body).not.toContain(config.NVR_PASS);
    await app.close();
  });

  it('derives the go2rtc public base from the forwarded host when unset', async () => {
    const client = new StubClient(deviceDocuments());
    const channelService = new ChannelService(client);
    const built = buildTestApp({
      client,
      channelService,
      authenticate: async () => true,
      config: { GO2RTC_PUBLIC_URL: undefined },
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: '/api/streams',
      cookies: { sid },
      headers: { 'x-forwarded-host': '192.0.2.61:3001', 'x-forwarded-proto': 'http' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().publicBase).toBe('http://192.0.2.61:1984');
    await built.app.close();
  });

  it('streams a JPEG snapshot with a private 2 second cache', async () => {
    const { app, sid, client } = await authedApp();

    const response = await app.inject({
      method: 'GET',
      url: '/api/channels/1/snapshot?width=1920&height=1080',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.headers['cache-control']).toBe('private, max-age=2');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.rawPayload.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(client.binaryCalls).toEqual([
      '/ISAPI/Streaming/channels/101/picture?videoResolutionWidth=1920&videoResolutionHeight=1080',
    ]);
    await app.close();
  });

  it('returns 404 for unknown and offline channels without calling the device', async () => {
    const { app, sid, client } = await authedApp();

    const unknown = await app.inject({
      method: 'GET',
      url: '/api/channels/99/snapshot',
      cookies: { sid },
    });
    const offline = await app.inject({
      method: 'GET',
      url: '/api/channels/3/snapshot',
      cookies: { sid },
    });

    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'channel_not_found' });
    expect(offline.statusCode).toBe(404);
    expect(offline.json()).toEqual({ error: 'channel_offline' });
    expect(client.binaryCalls).toEqual([]);
    await app.close();
  });

  it('rejects a non-image device response with 502', async () => {
    const client = new StubClient(deviceDocuments(), () => ({
      stream: Readable.from([Buffer.from('<xml/>')]),
      contentType: 'application/xml',
    }));
    const built = buildTestApp({
      client,
      channelService: new ChannelService(client),
      authenticate: async () => true,
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: '/api/channels/1/snapshot',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: 'snapshot_unavailable' });
    await built.app.close();
  });

  it('validates snapshot query parameters', async () => {
    const { app, sid } = await authedApp();

    const response = await app.inject({
      method: 'GET',
      url: '/api/channels/1/snapshot?width=0&height=999999',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

describe('go2rtc stream registration', () => {
  interface FakeGo2Rtc {
    fetch: typeof fetch;
    streams: Map<string, string>;
    requests: Array<{ method: string; url: string }>;
  }

  function fakeGo2Rtc(initial: Record<string, string> = {}): FakeGo2Rtc {
    const streams = new Map(Object.entries(initial));
    const requests: FakeGo2Rtc['requests'] = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      requests.push({ method, url: url.toString() });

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

    return { fetch: fetchImpl, streams, requests };
  }

  it('adds missing names, is idempotent, and removes only managed stale names', async () => {
    const fake = fakeGo2Rtc({
      ch1_main: 'rtsp://old',
      ch9_sub: 'rtsp://offline',
      'user-camera': 'rtsp://keep-me',
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const client = new Go2RtcClient({
      url: 'http://go2rtc:1984/',
      fetchImpl: fake.fetch,
      logger,
    });

    const desired = {
      ch1_main: 'rtsp://user:secret-password@nvr/Streaming/Channels/101',
      ch1_sub: 'rtsp://user:secret-password@nvr/Streaming/Channels/102',
      ch2_main: 'rtsp://user:secret-password@nvr/Streaming/Channels/201',
    };

    const first = await client.syncStreams(desired);
    expect(first.added.sort()).toEqual(['ch1_sub', 'ch2_main']);
    expect(first.removed).toEqual(['ch9_sub']);
    expect([...fake.streams.keys()].sort()).toEqual(
      ['ch1_main', 'ch1_sub', 'ch2_main', 'user-camera'].sort(),
    );

    const second = await client.syncStreams(desired);
    expect(second.added).toEqual([]);
    expect(second.removed).toEqual([]);
    expect(fake.streams.size).toBe(4);

    // The source URL contains a credential; it must never be logged.
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain('secret-password');
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('secret-password');
  });

  it('restartStreams deletes and re-adds managed sources so go2rtc dials again', async () => {
    const fake = fakeGo2Rtc({
      ch1_main: 'rtsp://old',
      ch1_sub: 'rtsp://old',
      ch9_sub: 'rtsp://slow-to-wake',
      'user-camera': 'rtsp://keep-me',
    });
    const client = new Go2RtcClient({ url: 'http://go2rtc:1984', fetchImpl: fake.fetch });

    const desired = {
      ch1_main: 'rtsp://nvr/Streaming/Channels/101',
      ch1_sub: 'rtsp://nvr/Streaming/Channels/102',
    };
    const result = await client.restartStreams(desired);

    expect(result.added.sort()).toEqual(['ch1_main', 'ch1_sub']);
    expect(fake.requests.filter((r) => r.method === 'DELETE')).toHaveLength(2);
    expect(fake.streams.get('ch1_main')).toBe('rtsp://nvr/Streaming/Channels/101');
    // Names the device is not reporting are left alone until the full sync.
    expect(fake.streams.get('ch9_sub')).toBe('rtsp://slow-to-wake');
    expect(fake.streams.get('user-camera')).toBe('rtsp://keep-me');
  });

  it('keeps managed streams when the device is offline and the channel list is empty', async () => {
    const fake = fakeGo2Rtc({ ch1_main: 'rtsp://old', ch1_sub: 'rtsp://old' });
    const client = new Go2RtcClient({ url: 'http://go2rtc:1984', fetchImpl: fake.fetch });

    const result = await client.syncStreams({});

    expect(result.removed).toEqual([]);
    expect([...fake.streams.keys()].sort()).toEqual(['ch1_main', 'ch1_sub']);
  });

  it('throws a typed error when go2rtc rejects registration', async () => {
    const fetchImpl = (async () => new Response(null, { status: 500 })) as typeof fetch;
    const client = new Go2RtcClient({ url: 'http://go2rtc:1984', fetchImpl });

    await expect(client.registerStream('ch1_sub', 'rtsp://nvr/102')).rejects.toMatchObject({
      name: 'Go2RtcError',
      operation: 'register_stream',
      status: 500,
      stream: 'ch1_sub',
    });
    await expect(client.registerStream('ch1_sub', 'rtsp://nvr/102')).rejects.toBeInstanceOf(
      Go2RtcError,
    );
  });

  it('builds encoded RTSP URLs from NVR config', () => {
    const url = rtspUrl(
      {
        ...config,
        NVR_HOST: 'http://192.0.2.10:80/path',
        NVR_USER: 'operator',
        NVR_PASS: 'p@ss word',
      },
      102,
    );

    expect(url).toBe('rtsp://operator:p%40ss%20word@192.0.2.10:554/Streaming/Channels/102');
  });

  it('maps only online channels with device stream IDs to desired sources', () => {
    const desired = desiredStreams(
      [
        {
          id: 1,
          name: 'Front',
          online: true,
          sourceIp: '192.0.2.6',
          streamIds: [101, 102],
          streams: { main: 'ch1_main', sub: 'ch1_sub' },
          streamParams: { main: null, sub: null },
          snapshotUrl: '/api/channels/1/snapshot',
        },
        {
          id: 2,
          name: 'Back',
          online: true,
          sourceIp: '192.0.2.3',
          streamIds: [201],
          streams: { main: 'ch2_main', sub: 'ch2_sub' },
          streamParams: { main: null, sub: null },
          snapshotUrl: '/api/channels/2/snapshot',
        },
        {
          id: 3,
          name: 'Offline',
          online: false,
          sourceIp: '192.0.2.4',
          streamIds: [301, 302],
          streams: { main: null, sub: null },
          streamParams: { main: null, sub: null },
          snapshotUrl: '/api/channels/3/snapshot',
        },
      ],
      config,
    );

    expect(Object.keys(desired).sort()).toEqual(['ch1_main', 'ch1_sub', 'ch2_main']);
    expect(desired.ch1_sub).toContain('/Streaming/Channels/102');
    expect(desired).not.toHaveProperty('ch2_sub');
    expect(desired).not.toHaveProperty('ch3_main');
  });
});
