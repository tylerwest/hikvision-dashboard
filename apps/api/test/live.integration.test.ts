import { describe, expect, it } from 'vitest';
import { loadConfig, loadEnvFiles } from '../src/config.js';
import { IsapiClient } from '../src/isapi/client.js';
import { RecordingsService } from '../src/isapi/recordings.js';
import { HealthService } from '../src/lib/health.js';
import { SystemService } from '../src/lib/system.js';

loadEnvFiles();

const host = process.env.NVR_HOST;
const describeLive = host ? describe : describe.skip;

describeLive('live device integration', () => {
  it('returns the documented health shape for the reference NVR', async () => {
    const config = loadConfig();
    const client = new IsapiClient({
      host: config.NVR_HOST,
      port: config.NVR_HTTP_PORT,
      user: config.NVR_USER,
      pass: config.NVR_PASS,
    });
    const health = await new HealthService(client, { ttlMs: 0 }).get();

    expect(health.degraded).toBe(false);
    expect(health.device?.model).toBeTruthy();
    expect(health.device?.firmware).toBeTruthy();
    expect(health.clock?.ok).toBeTypeOf('boolean');
    expect(Number.isNaN(Date.parse(health.clock?.deviceTime ?? ''))).toBe(false);

    const online = health.channels.filter((channel) => channel.online).map((channel) => channel.id);
    const offline = health.channels
      .filter((channel) => !channel.online)
      .map((channel) => channel.id);
    expect(online).toEqual(expect.arrayContaining([1, 2]));
    expect(offline).toEqual(expect.arrayContaining([3, 4]));

    expect(health.media).toBeNull();
  }, 30_000);

  it('reads system info, time, network, storage, and users', async () => {
    const config = loadConfig();
    const client = new IsapiClient({
      host: config.NVR_HOST,
      port: config.NVR_HTTP_PORT,
      user: config.NVR_USER,
      pass: config.NVR_PASS,
    });
    const system = new SystemService(client, { ttlMs: 0 });

    const info = await system.info();
    expect(info.model).toBeTruthy();
    expect(info.firmware).toBeTruthy();
    expect(info.serialNumber).toBeTruthy();
    expect(info.macAddress).toMatch(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i);
    expect(info.cpu?.utilization).toBeGreaterThanOrEqual(0);
    expect(info.memory?.usageMb).toBeGreaterThan(0);

    const time = await system.time();
    expect(Number.isNaN(Date.parse(time.localTime))).toBe(false);
    expect(time.timeMode).toBeTruthy();

    const network = await system.network();
    expect(network.ipAddress).toBe(config.NVR_HOST);
    expect(network.subnetMask).toMatch(/^\d{1,3}(?:\.\d{1,3}){3}$/);
    // UPnP is an operator setting; the read-only integration test only checks
    // that it parses, while the live UI test exercises the mutable toggle.
    expect(typeof network.upnpEnabled).toBe('boolean');

    const storage = await system.storage();
    expect(storage.capacityMb).toBeGreaterThan(0);
    expect(storage.usedMb).toBeGreaterThanOrEqual(0);
    expect(storage.freeKnown).toBeTypeOf('boolean');
    expect(storage.hdd.length).toBeGreaterThan(0);

    const users = await system.users();
    expect(users.length).toBeGreaterThan(0);
  }, 30_000);

  it('finds a recording through the days and search APIs', async () => {
    const config = loadConfig();
    const client = new IsapiClient({
      host: config.NVR_HOST,
      port: config.NVR_HTTP_PORT,
      user: config.NVR_USER,
      pass: config.NVR_PASS,
    });
    const health = await new HealthService(client, { ttlMs: 0 }).get();
    // The reference device rotates a loop recording and its clock drifts, so
    // derive the month from the device clock instead of hardcoding an archive
    // date. The 1970-05-11 fixture from research has since been overwritten.
    const deviceTime = new Date(health.clock?.deviceTime ?? '');
    expect(Number.isNaN(deviceTime.getTime())).toBe(false);

    const recordings = new RecordingsService({ client });
    // The loop recorder rotates and the clock can reset on a power cycle, so
    // walk back from the device month and, if that archive is empty (clock at
    // 1970), fall back to the host's current month instead of failing.
    const hostNow = new Date();
    const candidates: Array<[number, number]> = [];
    {
      let candidateYear = deviceTime.getUTCFullYear();
      let candidateMonth = deviceTime.getUTCMonth() + 1;
      for (let step = 0; step < 4; step += 1) {
        candidates.push([candidateYear, candidateMonth]);
        candidateMonth -= 1;
        if (candidateMonth === 0) {
          candidateMonth = 12;
          candidateYear -= 1;
        }
      }
    }
    candidates.push([hostNow.getUTCFullYear(), hostNow.getUTCMonth() + 1]);

    let year = candidates[0]![0];
    let month = candidates[0]![1];
    let days = await recordings.days(1, year, month);
    for (const [candidateYear, candidateMonth] of candidates) {
      if (days.days.length > 0) break;
      year = candidateYear;
      month = candidateMonth;
      days = await recordings.days(1, year, month);
    }
    expect(days.recordType).toBe('time');
    expect(days.days.length).toBeGreaterThan(0);

    const day = days.days[0]!;
    const start = new Date(Date.UTC(year, month - 1, day, 0, 0, 0)).toISOString();
    const end = new Date(Date.UTC(year, month - 1, day, 23, 59, 59)).toISOString();
    const search = await recordings.search(1, start, end);

    expect(search.items.length).toBeGreaterThan(0);
    expect(search.items[0]).toMatchObject({
      channel: 1,
      codec: expect.stringContaining('H.264'),
    });
    expect(search.items[0]?.start).toMatch(/Z$/);
    expect(search.items[0]?.end).toMatch(/Z$/);
    expect(search.items[0]?.playbackUri).toContain('/Streaming/tracks/101/');
    expect(search.items[0]?.playbackUri).not.toContain(`${config.NVR_USER}:`);
    expect(search.items[0]?.name).toBeTruthy();

    const uris = search.items.map((item) => item.playbackUri);
    expect(new Set(uris).size).toBe(uris.length);
  }, 30_000);
});
