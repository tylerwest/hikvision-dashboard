import { describe, expect, it } from 'vitest';
import { ENDPOINTS } from '../src/isapi/endpoints.js';
import { HealthService } from '../src/lib/health.js';
import { SystemService, toNtpServers, type SystemClient } from '../src/lib/system.js';
import { buildTestApp, login } from './helpers.js';

function documents(): Record<string, unknown> {
  return {
    [ENDPOINTS.deviceInfo]: {
      DeviceInfo: {
        deviceName: 'Network Video Recorder',
        model: 'TEST-NVR-MODEL',
        serialNumber: 'TEST-SERIAL-0000',
        macAddress: '02:00:00:00:00:00',
        firmwareVersion: 'TEST-FIRMWARE',
        firmwareReleasedDate: 'build YYYYMMDD',
        encoderVersion: 'TEST-ENCODER',
        encoderReleasedDate: 'build TEST-ENCODER-DATE',
        deviceType: 'IPC',
      },
    },
    [ENDPOINTS.status]: {
      DeviceStatus: {
        deviceUpTime: '11319632',
        CPUList: { CPU: { cpuDescription: 'ARMv7 Processor rev 1 (v7l)', cpuUtilization: '3' } },
        MemoryList: {
          Memory: {
            memoryDescription: 'DDR Memory',
            memoryUsage: '158.554688',
            memoryAvailable: '11.324219',
          },
        },
      },
    },
    [ENDPOINTS.time]: {
      Time: {
        timeMode: 'NTP',
        localTime: '1970-05-12T00:23:18-07:00',
        timeZone: 'CST+7:00:00',
      },
    },
    [ENDPOINTS.network]: {
      NetworkInterfaceList: {
        NetworkInterface: {
          id: '1',
          IPAddress: {
            addressingType: 'dynamic',
            ipAddress: '192.0.2.10',
            subnetMask: '255.255.255.0',
            DefaultGateway: { ipAddress: '192.0.2.254' },
            PrimaryDNS: { ipAddress: '192.0.2.53' },
            SecondaryDNS: { ipAddress: '0.0.0.0' },
          },
          Link: { MACAddress: '02:00:00:00:00:00' },
        },
      },
    },
    [ENDPOINTS.upnp]: { UPnP: { enabled: 'true' } },
    [ENDPOINTS.storage]: {
      storage: {
        hddList: {
          hdd: {
            id: '1',
            hddName: 'hdda',
            hddType: 'SATA',
            status: 'ok',
            capacity: '953869',
            freeSpace: '0',
            property: 'RW',
          },
        },
        workMode: 'quota',
      },
    },
    '/ISAPI/ContentMgmt/Storage/hdd/1/SMARTTest/status': {
      SmartTestStatus: {
        id: '1',
        temprature: '37',
        powerOnDay: '890',
        selfEvaluaingStatus: 'ok',
        allEvaluaingStatus: 'functional',
        selfTestStatus: 'not_tested',
      },
    },
    [ENDPOINTS.users]: {
      UserList: {
        User: {
          id: '1',
          userName: 'admin',
          userLevel: 'Administrator',
          attribute: { inherent: 'true' },
        },
      },
    },
    [ENDPOINTS.capabilities]: {
      DeviceCap: {
        SysCap: { IOCap: { IOInputPortNums: '0', IOOutputPortNums: '0' } },
        RacmCap: { isSupportTransCode: 'false' },
      },
    },
    [ENDPOINTS.sdkCapabilities]: { SdkCap: { isSupportHttpPlayback: 'true' } },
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
          { id: '3', online: 'false' },
          { id: '4', online: 'false' },
        ],
      },
    },
    [ENDPOINTS.channels]: {
      InputProxyChannelList: {
        InputProxyChannel: [
          { id: '1', name: 'Front Door' },
          { id: '2', name: 'Back Door' },
        ],
      },
    },
  };
}

class StubClient implements SystemClient {
  readonly calls: string[] = [];

  constructor(
    private readonly docs: Record<string, unknown>,
    private readonly failing: ReadonlySet<string> = new Set(),
  ) {}

  async get<T>(path: string): Promise<T> {
    this.calls.push(path);
    if (this.failing.has(path)) throw new Error(`failing path: ${path}`);
    if (!(path in this.docs)) throw new Error(`unexpected path: ${path}`);
    return this.docs[path] as T;
  }
}

describe('SystemService', () => {
  it('normalizes device info, status, time, network, storage, and users', async () => {
    const client = new StubClient(documents());
    const service = new SystemService(client, {
      now: () => Date.parse('2026-12-01T12:00:00Z'),
    });

    const info = await service.info();
    expect(info).toMatchObject({
      model: 'TEST-NVR-MODEL',
      firmware: 'TEST-FIRMWARE',
      firmwareReleasedDate: 'build YYYYMMDD',
      encoder: 'TEST-ENCODER',
      deviceType: 'IPC',
      serialNumber: 'TEST-SERIAL-0000',
      macAddress: '02:00:00:00:00:00',
      uptimeSeconds: 11319632,
      cpu: { utilization: 3 },
      memory: { usageMb: 158.554688, availableMb: 11.324219 },
    });

    const time = await service.time();
    expect(time).toMatchObject({
      timeMode: 'NTP',
      localTime: '1970-05-12T00:23:18-07:00',
      timeZone: 'CST+7:00:00',
      serverTime: '2026-12-01T12:00:00.000Z',
      ok: false,
      ntpServers: [],
      ntpConfigured: false,
    });
    expect(time.skewSeconds).toBeLessThan(-120);

    expect(await service.network()).toEqual({
      ipAddress: '192.0.2.10',
      subnetMask: '255.255.255.0',
      gateway: '192.0.2.254',
      primaryDns: '192.0.2.53',
      secondaryDns: '0.0.0.0',
      addressingType: 'dynamic',
      macAddress: '02:00:00:00:00:00',
      upnpEnabled: true,
    });

    expect(await service.storage()).toEqual({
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
    });

    expect(await service.users()).toEqual([
      { id: 1, userName: 'admin', userLevel: 'Administrator', inherent: true },
    ]);
  });

  it('caches each section for 20 seconds', async () => {
    const client = new StubClient(documents());
    let now = 1_000_000;
    const service = new SystemService(client, { now: () => now });

    await service.info();
    const callsAfterFirst = client.calls.length;
    await service.info();
    expect(client.calls.length).toBe(callsAfterFirst);

    now += 20_000;
    await service.info();
    expect(client.calls.length).toBeGreaterThan(callsAfterFirst);
  });
});

describe('system routes', () => {
  async function appWithSystem() {
    const client = new StubClient(documents());
    const built = buildTestApp({
      client,
      systemService: new SystemService(client),
      healthService: new HealthService(client),
      authenticate: async () => true,
    });
    const { sid } = await login(built.app);
    if (!sid) throw new Error('login failed');
    return { ...built, client, sid };
  }

  it('returns the device identifiers with the system info', async () => {
    const { app, sid } = await appWithSystem();

    const response = await app.inject({
      method: 'GET',
      url: '/api/system/info',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, max-age=15');
    expect(response.json()).toMatchObject({
      model: 'TEST-NVR-MODEL',
      serialNumber: 'TEST-SERIAL-0000',
      macAddress: '02:00:00:00:00:00',
      address: '192.0.2.10',
    });
    await app.close();
  });

  it('serves every read model and no write endpoint', async () => {
    const { app, sid } = await appWithSystem();

    for (const path of [
      '/api/system/time',
      '/api/system/network',
      '/api/system/storage',
      '/api/system/users',
      '/api/warnings',
    ]) {
      const response = await app.inject({ method: 'GET', url: path, cookies: { sid } });
      expect(response.statusCode, `${path}: ${response.body}`).toBe(200);
    }

    const write = await app.inject({
      method: 'PUT',
      url: '/api/system/time',
      cookies: { sid },
    });
    // The CSRF hook rejects an authenticated mutation before routing; either
    // 403 (no token) or 404 (no handler) proves no write route is exposed.
    expect([403, 404]).toContain(write.statusCode);
    await app.close();
  });

  it('returns a throughput sample without contacting the device', async () => {
    const client = new StubClient(documents());
    let now = 1_000_000;
    const rx = [1_000_000_000, 1_125_000_000];
    let index = 0;
    const health = new HealthService(client, {
      now: () => now,
      readRxBytes: () => rx[Math.min(index++, rx.length - 1)] ?? null,
    });
    const built = buildTestApp({
      client,
      systemService: new SystemService(client),
      healthService: health,
      authenticate: async () => true,
    });
    const { app } = built;

    const unauthenticated = await app.inject({ method: 'GET', url: '/api/system/throughput' });
    expect(unauthenticated.statusCode).toBe(401);

    const { sid } = await login(app);
    if (!sid) throw new Error('login failed');

    // Prime the sampler baseline; sampling itself must not fetch.
    expect(health.sampleThroughput()).toBeNull();
    now += 10_000;
    const callsBefore = client.calls.length;

    const response = await app.inject({
      method: 'GET',
      url: '/api/system/throughput',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { networkRxBytesPerSecond: unknown; sampledAt: unknown };
    expect(body.networkRxBytesPerSecond).toBe(12_500_000);
    expect(typeof body.sampledAt).toBe('string');
    expect(Number.isNaN(Date.parse(body.sampledAt as string))).toBe(false);
    expect(client.calls.length).toBe(callsBefore);
    await app.close();
  });

  it('derives NTP, clock, UPnP, and offline warnings', async () => {
    const { app, sid } = await appWithSystem();

    const response = await app.inject({
      method: 'GET',
      url: '/api/warnings',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, max-age=10');
    const body = response.json() as {
      warnings: Array<{ id: string }>;
      incomplete: boolean;
      unavailable: string[];
    };
    expect(body.warnings.map((warning) => warning.id)).toEqual(['ntp', 'clock', 'upnp', 'offline']);
    expect(body.incomplete).toBe(false);
    expect(body.unavailable).toEqual([]);
    await app.close();
  });

  it('reports a partial warnings list as incomplete when one source fails', async () => {
    // The network probe only fails when both of its reads fail; health and
    // time keep deriving the warnings they can still see.
    const client = new StubClient(documents(), new Set([ENDPOINTS.network, ENDPOINTS.upnp]));
    const built = buildTestApp({
      client,
      systemService: new SystemService(client),
      healthService: new HealthService(client),
      authenticate: async () => true,
    });
    const { app } = built;
    const { sid } = await login(app);
    if (!sid) throw new Error('login failed');

    const response = await app.inject({
      method: 'GET',
      url: '/api/warnings',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, max-age=10');
    const body = response.json() as {
      warnings: Array<{ id: string }>;
      incomplete: boolean;
      unavailable: string[];
    };
    expect(body.incomplete).toBe(true);
    expect(body.unavailable).toEqual(['network']);
    expect(body.warnings.map((warning) => warning.id)).toEqual(['ntp', 'clock', 'offline']);
    await app.close();
  });

  it('reports incomplete when health itself reports a failed probe', async () => {
    // HealthService.get() never rejects for one failed device probe: the
    // storage read fails, so the health document carries
    // `warnings: ['storage']` and `storage: null` at 200. The route probes
    // all resolve, so `unavailable` stays empty, but the derived list is
    // still partial and must not read as complete.
    const client = new StubClient(documents(), new Set([ENDPOINTS.storage]));
    const built = buildTestApp({
      client,
      systemService: new SystemService(client),
      healthService: new HealthService(client),
      authenticate: async () => true,
    });
    const { app } = built;
    const { sid } = await login(app);
    if (!sid) throw new Error('login failed');

    const response = await app.inject({
      method: 'GET',
      url: '/api/warnings',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      warnings: Array<{ id: string }>;
      incomplete: boolean;
      unavailable: string[];
    };
    expect(body.incomplete).toBe(true);
    expect(body.unavailable).toEqual([]);
    expect(body.warnings.map((warning) => warning.id)).toEqual(['ntp', 'clock', 'upnp', 'offline']);
    await app.close();
  });

  it('returns 503 when every warnings probe fails', async () => {
    const client = new StubClient({});
    const health = new HealthService(client);
    // The 503 path is a defensive branch: HealthService.get() never rejects
    // in production (it degrades instead), so force the probe the route calls
    // to fail alongside the empty system client.
    health.get = async () => {
      throw new Error('health unavailable');
    };
    const built = buildTestApp({
      client,
      systemService: new SystemService(client),
      healthService: health,
      authenticate: async () => true,
    });
    const { app } = built;
    const { sid } = await login(app);
    if (!sid) throw new Error('login failed');

    const response = await app.inject({
      method: 'GET',
      url: '/api/warnings',
      cookies: { sid },
    });

    expect(response.statusCode).toBe(503);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      error: 'warnings_unavailable',
      message: 'The dashboard could not read device warnings.',
    });
    await app.close();
  });
});

describe('toNtpServers', () => {
  it('reads both the collection and the single-server document shape', () => {
    expect(
      toNtpServers({
        NTPServerList: {
          NTPServer: [
            {
              id: '1',
              addressingType: 'hostname',
              hostName: 'pool.ntp.org',
              portNo: '123',
            },
          ],
        },
      }),
    ).toEqual([{ id: 1, addressingType: 'hostname', hostName: 'pool.ntp.org', portNo: 123 }]);

    expect(
      toNtpServers({
        NTPServer: {
          id: '1',
          addressingType: 'ipaddress',
          hostName: '192.0.2.11',
          portNo: '123',
        },
      }),
    ).toEqual([{ id: 1, addressingType: 'ipaddress', hostName: '192.0.2.11', portNo: 123 }]);
  });

  it('returns an empty list for an absent document', () => {
    expect(toNtpServers(undefined)).toEqual([]);
    expect(toNtpServers({})).toEqual([]);
  });
});
