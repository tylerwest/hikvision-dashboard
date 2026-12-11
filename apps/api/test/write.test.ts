import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { JsonlAuditStore } from '../src/audit/store.js';
import type { ChannelService } from '../src/lib/channels.js';
import { hashDocument } from '../src/write/update-isapi.js';
import { SystemService } from '../src/lib/system.js';
import type { NtpProbeResult } from '../src/lib/ntp.js';
import { parseXml } from '../src/isapi/xml.js';
import { IsapiHttpError, IsapiNetworkError, IsapiTimeoutError } from '../src/isapi/errors.js';
import { buildTestApp, login, loginWithCsrf } from './helpers.js';

/**
 * In-memory device that stores parsed XML documents. `put` parses the request
 * body exactly as the real client would, so tests exercise serialization.
 */
class FakeDevice {
  readonly docs = new Map<string, unknown>();
  readonly puts: Array<{ path: string; body: string }> = [];
  readonly gets: string[] = [];
  failPut: ((path: string) => Error | undefined) | undefined;

  constructor(docs: Record<string, unknown> = {}) {
    for (const [path, value] of Object.entries(docs)) this.docs.set(path, value);
  }

  async get<T>(path: string): Promise<T> {
    this.gets.push(path);
    if (!this.docs.has(path)) throw new Error(`unexpected GET ${path}`);
    return structuredClone(this.docs.get(path)) as T;
  }

  async put<T>(path: string, body: string): Promise<T> {
    this.puts.push({ path, body });
    const failure = this.failPut?.(path);
    if (failure) throw failure;
    this.docs.set(path, parseXml(body, path));
    return {} as T;
  }
}

const systemStub = { invalidate: () => {} } as unknown as SystemService;

function channelsStub(): ChannelService {
  return {
    get: async (id: number) =>
      id === 1
        ? {
            id: 1,
            name: 'Front Door',
            online: true,
            sourceIp: '192.0.2.6',
            streamIds: [101, 102],
            streams: { main: 'ch1_main', sub: 'ch1_sub' },
            streamParams: { main: null, sub: null },
            snapshotUrl: '/api/channels/1/snapshot',
          }
        : undefined,
    invalidate: () => {},
  } as unknown as ChannelService;
}

function motionDoc() {
  return {
    MotionDetection: {
      '@_version': '1.0',
      enabled: 'true',
      regionType: 'grid',
      Grid: { rowGranularity: '18', columnGranularity: '22' },
      MotionDetectionLayout: {
        '@_version': '1.0',
        sensitivityLevel: '4',
        layout: { gridMap: 'f'.repeat(108) },
      },
    },
  };
}

function timeDoc(localTime = '1970-06-03T17:13:29-07:00') {
  return {
    Time: {
      '@_version': '1.0',
      timeMode: 'NTP',
      localTime,
      timeZone: 'CST+7:00:00',
    },
  };
}

function ntpDoc() {
  return {
    NTPServer: {
      '@_version': '1.0',
      id: '1',
      addressingType: 'hostname',
      hostName: 'old.example',
      portNo: '123',
    },
  };
}

function privacyDoc() {
  return {
    PrivacyMask: {
      '@_version': '1.0',
      enabled: 'false',
      normalizedScreenSize: {
        normalizedScreenWidth: '704',
        normalizedScreenHeight: '576',
      },
      PrivacyMaskRegionList: { '@_version': '1.0' },
    },
  };
}

function channelDoc() {
  return {
    InputProxyChannel: {
      '@_version': '1.0',
      id: '3',
      name: 'IPCamera 03',
      sourceInputPortDescriptor: {
        proxyProtocol: 'HIKVISION',
        ipAddress: '192.0.2.4',
        userName: 'admin',
      },
      enableAnr: 'false',
    },
  };
}

function streamDoc() {
  return {
    StreamingChannel: {
      '@_version': '1.0',
      id: '101',
      channelName: '101',
      Video: {
        enabled: 'true',
        videoCodecType: 'H.264',
        videoResolutionWidth: '2560',
        videoResolutionHeight: '1440',
        vbrUpperCap: '4096',
        maxFrameRate: '0',
      },
    },
  };
}

function trackDoc() {
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  return {
    Track: {
      '@_version': '1.0',
      id: '101',
      TrackSchedule: {
        ScheduleBlockList: {
          ScheduleBlock: {
            '@_version': '1.0',
            ScheduleBlockGUID: '{00000000-0000-0000-0000-000000000000}',
            ScheduleAction: days.map((day, index) => ({
              id: String(index + 1),
              ScheduleActionStartTime: { DayOfWeek: day, TimeOfDay: '00:00:00' },
              ScheduleActionEndTime: {
                DayOfWeek: days[(index + 1) % days.length],
                TimeOfDay: '00:00:00',
              },
              ScheduleDSTEnable: 'false',
              Description: 'nothing',
              Actions: {
                Record: 'true',
                Log: 'false',
                SaveImg: 'false',
                ActionRecordingMode: 'CMR',
              },
            })),
          },
        },
      },
      CustomExtensionList: { CustomExtension: { PreRecordTimeSeconds: '5' } },
    },
  };
}

function lineDoc() {
  return {
    LineDetection: {
      '@_version': '1.0',
      id: '1',
      enabled: 'false',
      normalizedScreenSize: {
        normalizedScreenWidth: '1000',
        normalizedScreenHeight: '1000',
      },
      LineItemList: {
        LineItem: {
          id: '1',
          enabled: 'false',
          sensitivityLevel: '50',
          directionSensitivity: 'any',
          CoordinatesList: {
            Coordinates: [
              { positionX: '0', positionY: '1000' },
              { positionX: '0', positionY: '1000' },
            ],
          },
        },
      },
    },
  };
}

function fieldDoc() {
  return {
    FieldDetection: {
      '@_version': '1.0',
      id: '1',
      enabled: 'true',
      normalizedScreenSize: {
        normalizedScreenWidth: '1000',
        normalizedScreenHeight: '1000',
      },
      FieldDetectionRegionList: {
        FieldDetectionRegion: {
          id: '1',
          sensitivityLevel: '50',
          timeThreshold: '0',
          objectOccupation: '1',
          RegionCoordinatesList: {
            RegionCoordinates: [
              { positionX: '691', positionY: '438' },
              { positionX: '785', positionY: '353' },
              { positionX: '770', positionY: '315' },
            ],
          },
        },
      },
    },
  };
}

function osdDoc() {
  return {
    VideoOverlay: {
      '@_version': '1.0',
      normalizedScreenSize: {
        normalizedScreenWidth: '704',
        normalizedScreenHeight: '576',
      },
      attribute: { transparent: 'false', flashing: 'false' },
      TextOverlayList: {
        TextOverlay: [
          {
            id: '1',
            enabled: 'false',
            positionX: '0.000000',
            positionY: '0.000000',
            displayText: '',
          },
          {
            id: '2',
            enabled: 'false',
            positionX: '0.000000',
            positionY: '0.000000',
            displayText: '',
          },
        ],
      },
      DateTimeOverlay: {
        '@_version': '1.0',
        enabled: 'true',
        positionX: '0',
        positionY: '0',
      },
      channelNameOverlay: { enabled: 'true', positionX: '576', positionY: '544' },
    },
  };
}

async function makeApp(options: {
  device: FakeDevice;
  audit: JsonlAuditStore;
  system?: SystemService;
  probeNtp?: (host: string, port: number) => Promise<NtpProbeResult>;
}) {
  const built = buildTestApp({
    client: options.device,
    systemService: options.system ?? systemStub,
    channelService: channelsStub(),
    auditStore: options.audit,
    authenticate: async () => true,
    ...(options.probeNtp ? { ntpProbe: options.probeNtp } : {}),
    sleep: async () => {},
  });
  return built;
}

describe('safe write routes', () => {
  let dir: string;
  let audit: JsonlAuditStore;
  let app: FastifyInstance | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hik-write-'));
    audit = new JsonlAuditStore({ path: join(dir, 'audit.jsonl') });
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it('writes the time zone, preserves unknown fields, and audits the change', async () => {
    const device = new FakeDevice({ '/ISAPI/System/time': timeDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/system/time/zone',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { timeZone: 'MST+7:00:00' },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, timeZone: 'MST+7:00:00' });
    const stored = device.docs.get('/ISAPI/System/time') as {
      Time: Record<string, string>;
    };
    expect(stored.Time.timeZone).toBe('MST+7:00:00');
    expect(stored.Time.timeMode).toBe('NTP');
    expect(stored.Time.localTime).toBe('1970-06-03T17:13:29-07:00');
    expect(device.puts).toHaveLength(1);

    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items[0]).toMatchObject({
      action: 'system.timezone.write',
      result: 'success',
      userName: 'admin',
      changes: [{ field: 'Time.timeZone', before: 'CST+7:00:00', after: 'MST+7:00:00' }],
    });
  });

  it('writes America/Edmonton, which is UTC-6 year-round', async () => {
    const device = new FakeDevice({
      '/ISAPI/System/time': timeDoc('1970-06-03T17:13:29-06:00'),
    });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/system/time/zone',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { timeZone: 'CST+6:00:00' },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, timeZone: 'CST+6:00:00' });
    const stored = device.docs.get('/ISAPI/System/time') as {
      Time: Record<string, string>;
    };
    expect(stored.Time.timeZone).toBe('CST+6:00:00');
  });

  /**
   * The reference firmware changes the stored zone but leaves the wall clock
   * alone. That moves the device's instant, so the write must not look clean.
   */
  it('reports a clock skew when the firmware keeps the wall clock on a zone change', async () => {
    class StuckClockDevice extends FakeDevice {
      override async put<T>(path: string, body: string): Promise<T> {
        await super.put<T>(path, body);
        if (path === '/ISAPI/System/time') {
          const doc = this.docs.get(path) as { Time: Record<string, string> };
          doc.Time.localTime = doc.Time.localTime.replace('-07:00', '-06:00');
        }
        return {} as T;
      }
    }
    const device = new StuckClockDevice({
      '/ISAPI/System/time': timeDoc('1970-06-03T17:13:29-07:00'),
    });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/system/time/zone',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { timeZone: 'CST+6:00:00' },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      timeZone: 'CST+6:00:00',
      clockOk: false,
      clockSkewSeconds: -3600,
    });
  });

  it('accepts the firmware-normalized read-back for a DST time zone', async () => {
    class NormalizingDevice extends FakeDevice {
      override async put<T>(path: string, body: string): Promise<T> {
        await super.put<T>(path, body);
        if (path === '/ISAPI/System/time') {
          const doc = this.docs.get(path) as { Time: Record<string, string> };
          // The reference firmware echoes `MDT+6:00:00` as `MDT06:00:00`.
          doc.Time.timeZone = doc.Time.timeZone.replace('MDT+', 'MDT');
        }
        return {} as T;
      }
    }
    const device = new NormalizingDevice({ '/ISAPI/System/time': timeDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const zone = 'MST+7:00:00MDT+6:00:00,M3.2.0/02:00:00,M11.1.0/02:00:00';
    const response = await app.inject({
      method: 'PUT',
      url: '/api/system/time/zone',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { timeZone: zone },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ ok: true });
  });

  it('rejects a time zone the firmware list does not contain', async () => {
    const device = new FakeDevice({ '/ISAPI/System/time': timeDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/system/time/zone',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { timeZone: 'America/Denver' },
    });

    expect(response.statusCode, response.body).toBe(400);
    expect(device.puts).toHaveLength(0);
  });

  it('writes the NTP server, switches to NTP mode, and audits both writes', async () => {
    const device = new FakeDevice({
      '/ISAPI/System/time': timeDoc(),
      '/ISAPI/System/time/ntpServers/1': ntpDoc(),
    });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/system/time/ntp',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { hostName: 'pool.ntp.org', portNo: 123 },
    });

    expect(response.statusCode, response.body).toBe(200);
    const storedNtp = device.docs.get('/ISAPI/System/time/ntpServers/1') as {
      NTPServer: Record<string, string>;
    };
    expect(storedNtp.NTPServer).toMatchObject({
      hostName: 'pool.ntp.org',
      portNo: '123',
      addressingType: 'hostname',
      id: '1',
    });
    const storedTime = device.docs.get('/ISAPI/System/time') as {
      Time: Record<string, string>;
    };
    expect(storedTime.Time.timeMode).toBe('NTP');
    expect(storedTime.Time.localTime).toBe('1970-06-03T17:13:29-07:00');

    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items.map((entry) => entry.action)).toEqual(
      expect.arrayContaining(['system.ntp.write', 'system.time.mode']),
    );
    expect(JSON.stringify(entries.items)).not.toContain('password');
  });

  it('creates the NTP slot when the device has no document yet', async () => {
    const device = new FakeDevice({ '/ISAPI/System/time': timeDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/system/time/ntp',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { hostName: '192.0.2.11' },
    });

    expect(response.statusCode, response.body).toBe(200);
    const stored = device.docs.get('/ISAPI/System/time/ntpServers/1') as {
      NTPServer: Record<string, string>;
    };
    expect(stored.NTPServer).toMatchObject({
      hostName: '192.0.2.11',
      addressingType: 'ipaddress',
      portNo: '123',
    });
  });

  it('returns 409 for a stale editor hash and writes nothing', async () => {
    const device = new FakeDevice({ '/ISAPI/System/time': timeDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/channels/3',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { name: 'Renamed', expectedHash: 'stale' },
    });

    // No channel document in this fixture, so the read fails before the hash
    // comparison; add the document and retry below.
    expect(response.statusCode).toBeGreaterThanOrEqual(400);

    device.docs.set('/ISAPI/ContentMgmt/InputProxy/channels/3', channelDoc());
    const retry = await app.inject({
      method: 'PUT',
      url: '/api/channels/3',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { name: 'Renamed', expectedHash: 'stale' },
    });
    expect(retry.statusCode).toBe(409);
    expect(retry.json()).toMatchObject({ error: 'write_conflict' });
    expect(device.puts).toHaveLength(0);

    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items[0]).toMatchObject({ action: 'channel.name.write', result: 'failure' });
  });

  it('renames a channel, preserves the source descriptor, and audits it', async () => {
    const device = new FakeDevice({
      '/ISAPI/ContentMgmt/InputProxy/channels/3': channelDoc(),
    });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/channels/3',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { name: 'Test Camera' },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ channel: { id: 3, name: 'Test Camera' } });
    const stored = device.docs.get('/ISAPI/ContentMgmt/InputProxy/channels/3') as {
      InputProxyChannel: {
        name: string;
        enableAnr: string;
        sourceInputPortDescriptor: Record<string, string>;
      };
    };
    expect(stored.InputProxyChannel.name).toBe('Test Camera');
    expect(stored.InputProxyChannel.sourceInputPortDescriptor.ipAddress).toBe('192.0.2.4');
    expect(stored.InputProxyChannel.enableAnr).toBe('false');
  });

  it('writes stream parameters and verifies the read-back', async () => {
    const device = new FakeDevice({ '/ISAPI/Streaming/channels/101': streamDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/channels/1/streams/main',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { width: 1920, height: 1080, bitrateKbps: 2048, frameRate: 25 },
    });

    expect(response.statusCode, response.body).toBe(200);
    const stored = device.docs.get('/ISAPI/Streaming/channels/101') as {
      StreamingChannel: { Video: Record<string, string> };
    };
    expect(stored.StreamingChannel.Video).toMatchObject({
      videoResolutionWidth: '1920',
      videoResolutionHeight: '1080',
      vbrUpperCap: '2048',
      maxFrameRate: '25',
    });
  });

  it('rejects unsupported stream parameters before any device write', async () => {
    const device = new FakeDevice({ '/ISAPI/Streaming/channels/101': streamDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/channels/1/streams/main',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { width: 1234, height: 567, bitrateKbps: 2048, frameRate: 25 },
    });

    expect(response.statusCode).toBe(400);
    expect(device.puts).toHaveLength(0);
  });

  it('writes and verifies a seven-day recording plan while preserving extensions', async () => {
    const device = new FakeDevice({ '/ISAPI/ContentMgmt/record/tracks/101': trackDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const read = await app.inject({
      method: 'GET',
      url: '/api/recordings/tracks/101/plan',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
    });
    expect(read.statusCode, read.body).toBe(200);
    const plan = read.json() as { days: Array<Record<string, unknown>>; hash: string };

    const days = plan.days.map((day) => ({
      ...day,
      startTime: '08:00:00',
      endTime: '18:00:00',
    }));
    const response = await app.inject({
      method: 'PUT',
      url: '/api/recordings/tracks/101/plan',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { days, expectedHash: plan.hash },
    });

    expect(response.statusCode, response.body).toBe(200);
    const stored = device.docs.get('/ISAPI/ContentMgmt/record/tracks/101') as {
      Track: {
        CustomExtensionList: { CustomExtension: { PreRecordTimeSeconds: string } };
        TrackSchedule: {
          ScheduleBlockList: {
            ScheduleBlock: {
              ScheduleAction: Array<{
                ScheduleActionStartTime: { TimeOfDay: string };
                ScheduleActionEndTime: { DayOfWeek: string };
                Description: string;
              }>;
            };
          };
        };
      };
    };
    expect(stored.Track.CustomExtensionList.CustomExtension.PreRecordTimeSeconds).toBe('5');
    expect(stored.Track.TrackSchedule.ScheduleBlockList.ScheduleBlock.ScheduleAction).toHaveLength(
      7,
    );
    const monday = stored.Track.TrackSchedule.ScheduleBlockList.ScheduleBlock.ScheduleAction[0];
    expect(monday.ScheduleActionStartTime.TimeOfDay).toBe('08:00:00');
    expect(monday.ScheduleActionEndTime.DayOfWeek).toBe('Monday');
    expect(monday.Description).toBe('nothing');
  });

  it('reads and writes the motion grid using the device dimensions', async () => {
    const device = new FakeDevice({
      '/ISAPI/ContentMgmt/InputProxy/channels/1/video/motionDetection': motionDoc(),
    });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const read = await app.inject({
      method: 'GET',
      url: '/api/editors/1/motion',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ rows: 18, columns: 22, sensitivityLevel: 4 });

    const gridMap = `${'f'.repeat(107)}0`;
    const response = await app.inject({
      method: 'PUT',
      url: '/api/editors/1/motion',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { enabled: true, sensitivityLevel: 5, gridMap, expectedHash: read.json().hash },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ gridMap, sensitivityLevel: 5 });
    const stored = device.docs.get(
      '/ISAPI/ContentMgmt/InputProxy/channels/1/video/motionDetection',
    ) as {
      MotionDetection: {
        MotionDetectionLayout: { layout: { gridMap: string } };
      };
    };
    expect(stored.MotionDetection.MotionDetectionLayout.layout.gridMap).toBe(gridMap);
  });

  it('infers the privacy-mask coordinate scale and writes a polygon', async () => {
    const device = new FakeDevice({
      '/ISAPI/ContentMgmt/InputProxy/channels/1/video/privacyMask': privacyDoc(),
    });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const read = await app.inject({
      method: 'GET',
      url: '/api/editors/1/privacy',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
    });
    expect(read.json()).toMatchObject({ scale: { width: 704, height: 576 } });

    const response = await app.inject({
      method: 'PUT',
      url: '/api/editors/1/privacy',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {
        enabled: true,
        expectedHash: read.json().hash,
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
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ enabled: true, regions: [{ id: 1 }] });
  });

  it('rejects a point outside the device scale', async () => {
    const device = new FakeDevice({
      '/ISAPI/ContentMgmt/InputProxy/channels/1/video/privacyMask': privacyDoc(),
    });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/editors/1/privacy',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {
        enabled: true,
        regions: [
          {
            points: [
              { x: 10, y: 20 },
              { x: 900, y: 20 },
              { x: 900, y: 300 },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(400);
    expect(device.puts).toHaveLength(0);
  });

  it('reads and writes a line rule with direction and two-point geometry', async () => {
    const device = new FakeDevice({ '/ISAPI/Smart/LineDetection/1': lineDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const read = await app.inject({
      method: 'GET',
      url: '/api/editors/1/line',
      cookies: { sid: ticket.sid },
    });
    expect(read.json()).toMatchObject({ scale: { width: 1000, height: 1000 } });

    const response = await app.inject({
      method: 'PUT',
      url: '/api/editors/1/line',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {
        enabled: true,
        expectedHash: read.json().hash,
        items: [
          {
            id: 1,
            enabled: true,
            sensitivityLevel: 60,
            direction: 'left-right',
            points: [
              { x: 100, y: 200 },
              { x: 800, y: 900 },
            ],
          },
        ],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      enabled: true,
      items: [{ direction: 'left-right', sensitivityLevel: 60 }],
    });
  });

  it('reads and writes a field polygon', async () => {
    const device = new FakeDevice({ '/ISAPI/Smart/FieldDetection/1': fieldDoc() });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const read = await app.inject({
      method: 'GET',
      url: '/api/editors/1/field',
      cookies: { sid: ticket.sid },
    });
    expect(read.json()).toMatchObject({ enabled: true, scale: { width: 1000, height: 1000 } });

    const response = await app.inject({
      method: 'PUT',
      url: '/api/editors/1/field',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {
        enabled: true,
        expectedHash: read.json().hash,
        regions: [
          {
            id: 1,
            sensitivityLevel: 55,
            timeThreshold: 2,
            objectOccupation: 10,
            points: [
              { x: 100, y: 100 },
              { x: 500, y: 100 },
              { x: 500, y: 500 },
              { x: 100, y: 500 },
            ],
          },
        ],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ regions: [{ sensitivityLevel: 55 }] });
  });

  it('writes OSD text, date/time, and channel-name placement using the 704×576 scale', async () => {
    const device = new FakeDevice({
      '/ISAPI/ContentMgmt/InputProxy/channels/1/video/overlays': osdDoc(),
    });
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const read = await app.inject({
      method: 'GET',
      url: '/api/editors/1/osd',
      cookies: { sid: ticket.sid },
    });
    expect(read.json()).toMatchObject({
      scale: { width: 704, height: 576 },
      dateTime: { enabled: true, x: 0, y: 0 },
    });

    const response = await app.inject({
      method: 'PUT',
      url: '/api/editors/1/osd',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {
        expectedHash: read.json().hash,
        textOverlays: [
          { id: 1, enabled: true, positionX: 10.5, positionY: 20, text: 'Lobby' },
          { id: 2, enabled: false, positionX: 0, positionY: 0, text: '' },
        ],
        channelName: { enabled: true, x: 576, y: 544 },
        dateTime: { enabled: false, x: 12, y: 34 },
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    const saved = response.json() as { textOverlays: Array<Record<string, unknown>> };
    expect(saved.textOverlays[0]).toMatchObject({ id: 1, enabled: true, text: 'Lobby' });
    const stored = device.docs.get('/ISAPI/ContentMgmt/InputProxy/channels/1/video/overlays') as {
      VideoOverlay: {
        attribute: { transparent: string; flashing: string };
        DateTimeOverlay: {
          '@_version': string;
          enabled: string;
          positionX: string;
          positionY: string;
        };
      };
    };
    expect(stored.VideoOverlay.DateTimeOverlay).toMatchObject({
      '@_version': '1.0',
      enabled: 'false',
      positionX: '12',
      // The device stores system overlays on 32-pixel text rows.
      positionY: '32',
    });
    expect(stored.VideoOverlay.attribute).toEqual({ transparent: 'false', flashing: 'false' });
  });

  it('returns 401 to an unauthenticated write', async () => {
    const device = new FakeDevice({
      '/ISAPI/ContentMgmt/InputProxy/channels/3': channelDoc(),
    });
    const built = await makeApp({ device, audit });
    app = built.app;

    const response = await app.inject({
      method: 'PUT',
      url: '/api/channels/3',
      payload: { name: 'Nope' },
    });

    expect(response.statusCode).toBe(401);
    expect(device.puts).toHaveLength(0);
  });

  it('does not retry a failed device write', async () => {
    const device = new FakeDevice({
      '/ISAPI/ContentMgmt/InputProxy/channels/3': channelDoc(),
    });
    device.failPut = () => new Error('device rejected');
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'PUT',
      url: '/api/channels/3',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: { name: 'Test Camera' },
    });

    expect(response.statusCode).toBe(500);
    expect(device.puts).toHaveLength(1);
    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items[0]).toMatchObject({ result: 'failure', action: 'channel.name.write' });
  });

  it('reboots the device and audits the action', async () => {
    const device = new FakeDevice();
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'POST',
      url: '/api/system/reboot',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {},
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ ok: true, rebooting: true, confirmed: true });
    expect(device.puts).toEqual([{ path: '/ISAPI/System/reboot', body: '' }]);
    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items[0]).toMatchObject({
      result: 'success',
      action: 'system.reboot',
      target: '/ISAPI/System/reboot',
      changes: [{ field: 'power', before: 'on', after: 'restarting' }],
    });
  });

  it('treats a dropped connection during reboot as unconfirmed, never audited success', async () => {
    const device = new FakeDevice();
    device.failPut = (path) =>
      path === '/ISAPI/System/reboot'
        ? new IsapiNetworkError(
            path,
            Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
            { causeCode: 'ECONNRESET', requestDispatched: true },
          )
        : undefined;
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'POST',
      url: '/api/system/reboot',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {},
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      rebooting: true,
      confirmed: false,
      connectionDropped: true,
    });
    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items[0]).toMatchObject({
      result: 'failure',
      action: 'system.reboot',
      changes: [{ field: 'power', before: 'on', after: 'restarting-unconfirmed' }],
    });
  });

  it('treats a reboot timeout as unconfirmed', async () => {
    const device = new FakeDevice();
    device.failPut = (path) =>
      path === '/ISAPI/System/reboot'
        ? new IsapiTimeoutError(path, 15_000, { requestDispatched: true })
        : undefined;
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'POST',
      url: '/api/system/reboot',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {},
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      rebooting: true,
      confirmed: false,
      connectionDropped: true,
    });
    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items[0]).toMatchObject({
      result: 'failure',
      action: 'system.reboot',
      changes: [{ field: 'power', before: 'on', after: 'restarting-unconfirmed' }],
    });
  });

  it('fails a reboot that never reached the device and audits the failure', async () => {
    const device = new FakeDevice();
    device.failPut = (path) =>
      path === '/ISAPI/System/reboot'
        ? new IsapiNetworkError(
            path,
            Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
            { causeCode: 'ECONNREFUSED', requestDispatched: false },
          )
        : undefined;
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'POST',
      url: '/api/system/reboot',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {},
    });

    expect(response.statusCode, response.body).toBe(502);
    expect(response.json()).toEqual({ error: 'reboot_failed', rebooting: false, confirmed: false });
    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items[0]).toMatchObject({ result: 'failure', action: 'system.reboot' });
    expect(entries.items[0]?.changes).toBeUndefined();
  });

  it('reports a refused reboot and audits the failure', async () => {
    const device = new FakeDevice();
    device.failPut = (path) =>
      path === '/ISAPI/System/reboot' ? new IsapiHttpError(403, path) : undefined;
    const built = await makeApp({ device, audit });
    app = built.app;
    const ticket = await loginWithCsrf(app);

    const response = await app.inject({
      method: 'POST',
      url: '/api/system/reboot',
      cookies: { sid: ticket.sid, _csrf: ticket.csrfCookie },
      headers: { 'x-csrf-token': ticket.csrfToken },
      payload: {},
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: 'reboot_failed', rebooting: false, confirmed: false });
    const entries = await audit.list({ limit: 10, offset: 0 });
    expect(entries.items[0]).toMatchObject({ result: 'failure', action: 'system.reboot' });
  });

  it('keeps the configuration write inventory on auditedWrite', async () => {
    const routesDir = new URL('../src/routes/', import.meta.url);
    const routes: string[] = [];

    // The configuration route writes the local /data file, not the device.
    const localConfigRoutes = new Set(['config.ts']);

    for (const file of (await readdir(routesDir)).filter((name) => name.endsWith('.ts'))) {
      if (localConfigRoutes.has(file)) continue;
      const source = await readFile(new URL(file, routesDir), 'utf8');
      const puts = [...source.matchAll(/app\.put(?:<[^>]*>)?\s*\(\s*'([^']+)'/g)].map(
        (match) => match[1]!,
      );
      if (puts.length === 0) continue;
      expect(source, `${file} must route writes through auditedWrite`).toContain(
        "from '../write/audited-write.js'",
      );
      routes.push(...puts);
    }

    expect(routes.sort()).toEqual(
      [
        '/api/channels/:id',
        '/api/channels/:id/plan',
        '/api/channels/:id/streams/:kind',
        '/api/editors/:channel/:kind',
        '/api/recordings/tracks/:id/plan',
        '/api/system/network/upnp',
        '/api/system/time/ntp',
        '/api/system/time/zone',
      ].sort(),
    );
  });

  it('hashes the same document stably and changes the hash with content', () => {
    expect(hashDocument({ b: 2, a: 1 })).toBe(hashDocument({ a: 1, b: 2 }));
    expect(hashDocument({ a: 1 })).not.toBe(hashDocument({ a: 2 }));
  });
});

describe('audit route', () => {
  it('returns recent entries to an admin and pages them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hik-audit-'));
    const store = new JsonlAuditStore({ path: join(dir, 'audit.jsonl') });
    for (let index = 0; index < 3; index += 1) {
      await store.record({
        userName: 'admin',
        action: 'test.write',
        target: `/target/${index}`,
        result: 'success',
        requestSha256: `hash-${index}`,
      });
    }
    const built = buildTestApp({ auditStore: store, authenticate: async () => true });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');

    const response = await built.app.inject({
      method: 'GET',
      url: '/api/audit?limit=2&offset=0',
      cookies: { sid },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ total: 3, limit: 2, offset: 0 });
    expect((response.json() as { items: unknown[] }).items).toHaveLength(2);

    await built.app.close();
    await rm(dir, { recursive: true, force: true });
  });
});
