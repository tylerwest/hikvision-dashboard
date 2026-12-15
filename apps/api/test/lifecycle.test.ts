import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { recordAppRestart, recordDeviceRestart } from '../src/audit/lifecycle.js';
import { JsonlAuditStore } from '../src/audit/store.js';
import type {
  AuditEntry,
  AuditInput,
  AuditListOptions,
  AuditListResult,
  AuditStore,
} from '../src/audit/store.js';
import { startConfigured } from '../src/boot.js';
import { ENDPOINTS } from '../src/isapi/endpoints.js';
import { HealthService, type HealthClient } from '../src/lib/health.js';

class RecordingAudit implements AuditStore {
  readonly inputs: AuditInput[] = [];

  constructor(private readonly failure?: Error) {}

  async record(input: AuditInput): Promise<AuditEntry> {
    if (this.failure) throw this.failure;
    this.inputs.push(input);
    return { ...input, id: 'TEST-ID', ts: '2026-12-15T00:00:00.000Z' } as AuditEntry;
  }

  async list(_options: AuditListOptions): Promise<AuditListResult> {
    return { items: [], total: 0, shown: 0 };
  }
}

class SyncThrowingAudit extends RecordingAudit {
  override record(_input: AuditInput): Promise<AuditEntry> {
    throw new Error('store unavailable');
  }
}

describe('audit lifecycle', () => {
  it('records app.restart on configured boot', () => {
    const audit = new RecordingAudit();

    recordAppRestart(audit);

    expect(audit.inputs).toEqual([
      {
        userName: 'system',
        action: 'app.restart',
        target: 'dashboard',
        result: 'success',
        changes: [{ field: 'process', before: 'stopped', after: 'running' }],
      },
    ]);
  });

  it('records device.restart with a neutral target and the uptime drop', () => {
    const audit = new RecordingAudit();

    recordDeviceRestart(audit, { before: 7200, after: 60 });

    expect(audit.inputs).toEqual([
      {
        userName: 'system',
        action: 'device.restart',
        target: 'device',
        result: 'success',
        changes: [{ field: 'uptime', before: '7200', after: '60' }],
      },
    ]);
  });

  it('swallows a failed write and logs it instead of throwing', async () => {
    const logger = { warn: vi.fn() };
    const audit = new RecordingAudit(new Error('disk full'));

    expect(() => recordAppRestart(audit, logger)).not.toThrow();
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'app.restart' }),
      'lifecycle audit write failed',
    );

    expect(() => recordDeviceRestart(audit, { before: 100, after: 10 }, logger)).not.toThrow();
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'device.restart' }),
        'lifecycle audit write failed',
      ),
    );
  });

  it('swallows a synchronous store throw and logs it', () => {
    const logger = { warn: vi.fn() };
    const audit = new SyncThrowingAudit();

    expect(() => recordAppRestart(audit, logger)).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'app.restart', err: expect.any(Error) }),
      'lifecycle audit write failed',
    );
  });
});

describe('lifecycle wiring', () => {
  it('writes device.restart to a JSONL audit file when health detects a reboot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hik-lifecycle-'));
    const path = join(dir, 'audit.jsonl');
    try {
      const store = new JsonlAuditStore({ path });
      let uptime = '7200';
      let now = 0;
      const client: HealthClient = {
        async get<T>(requestPath: string): Promise<T> {
          if (requestPath === ENDPOINTS.deviceInfo) {
            return { DeviceInfo: { model: 'TEST-NVR-MODEL' } } as T;
          }
          if (requestPath === ENDPOINTS.status) {
            return { DeviceStatus: { deviceUpTime: uptime } } as T;
          }
          return {} as T;
        },
      };
      const service = new HealthService(client, {
        now: () => now,
        onReboot: ({ before, after }) => recordDeviceRestart(store, { before, after }),
      });

      await service.get();
      now += 10_000;
      uptime = '60';
      await service.get();

      await vi.waitFor(async () => {
        const text = await readFile(path, 'utf8').catch(() => '');
        expect(text.trim().split('\n').filter(Boolean)).toHaveLength(1);
      });
      const lines = (await readFile(path, 'utf8')).trim().split('\n');
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({
        action: 'device.restart',
        target: 'device',
        changes: [{ field: 'uptime', before: '7200', after: '60' }],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes app.restart once only after a configured-mode listen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hik-boot-'));
    const path = join(dir, 'audit.jsonl');
    try {
      const store = new JsonlAuditStore({ path });
      const events: string[] = [];
      const app = {
        listen: async () => {
          events.push('listen');
        },
        log: { warn: vi.fn() },
      } as unknown as FastifyInstance;
      const live = { startPeriodic: () => events.push('live') };

      await startConfigured({ app, audit: store, live, port: 3000 });

      await vi.waitFor(async () => {
        const text = await readFile(path, 'utf8').catch(() => '');
        expect(text.trim().split('\n').filter(Boolean)).toHaveLength(1);
      });
      const lines = (await readFile(path, 'utf8')).trim().split('\n');
      expect(JSON.parse(lines[0]!)).toMatchObject({ action: 'app.restart', target: 'dashboard' });
      expect(events).toEqual(['listen', 'live']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not write app.restart when the configured listen fails', async () => {
    const audit = new RecordingAudit();
    const live = { startPeriodic: vi.fn() };
    const app = {
      listen: async () => {
        throw new Error('port busy');
      },
      log: { warn: vi.fn() },
    } as unknown as FastifyInstance;

    await expect(startConfigured({ app, audit, live, port: 3000 })).rejects.toThrow('port busy');

    expect(audit.inputs).toEqual([]);
    expect(live.startPeriodic).not.toHaveBeenCalled();
  });
});
