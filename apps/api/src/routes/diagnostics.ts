import { execFile } from 'node:child_process';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireSession } from '../auth/guard.js';
import type { AppConfig } from '../config.js';
import { wallClockFromIso, type DeviceLogService } from '../isapi/logs.js';
import type { ClientEventsStore } from '../lib/client-events.js';
import { Go2RtcError, summarizeStreams, type Go2RtcStreamInfo } from '../lib/go2rtc.js';
import type { HealthService } from '../lib/health.js';
import { redactSecrets } from '../lib/logger.js';
import type { ExportQueue } from '../jobs/export-queue.js';
import type { PlaybackMedia } from '../jobs/playback-media.js';
import type { ThumbnailScheduler } from '../jobs/thumbnail-scheduler.js';

const execFileAsync = promisify(execFile);
const eventLoop = monitorEventLoopDelay({ resolution: 20 });
eventLoop.enable();

export interface DiagnosticsDependencies {
  health: HealthService;
  clientEvents: ClientEventsStore;
  go2rtc: { listStreams(): Promise<Record<string, Go2RtcStreamInfo>> };
  playbackMedia: PlaybackMedia;
  exportQueue: Pick<ExportQueue, 'isRunning' | 'list'>;
  thumbnailScheduler: Pick<ThumbnailScheduler, 'snapshot'>;
  /** Snapshots in flight right now, for the recorded-slot view. */
  snapshotsActive?: () => number;
  logs?: DeviceLogService;
  config: AppConfig;
}

let ffmpegVersionCache: Promise<string | null> | undefined;
function ffmpegVersion(path: string): Promise<string | null> {
  ffmpegVersionCache ??= execFileAsync(path, ['-version'], { timeout: 3_000 })
    .then(({ stdout }) => stdout.split('\n')[0]?.trim() ?? null)
    .catch(() => null);
  return ffmpegVersionCache;
}

async function packageVersion(): Promise<string | null> {
  try {
    const raw = await readFile(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

async function readTail(path: string, maxBytes: number): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return '';
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline >= 0 ? text.slice(newline + 1) : '';
    }
    return redactSecrets(text);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function fileSize(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size;
  } catch {
    return null;
  }
}

async function dirSummary(path: string): Promise<{ count: number; bytes: number } | null> {
  try {
    const names = await readdir(path);
    let bytes = 0;
    for (const name of names) {
      const info = await stat(join(path, name)).catch(() => null);
      if (info?.isFile()) bytes += info.size;
    }
    return { count: names.length, bytes };
  } catch {
    return null;
  }
}

/**
 * One-download troubleshooting bundle: current health, the transition ring,
 * per-endpoint failure counts, go2rtc stream counts (never source URLs),
 * recorded-slot owners, thumbnail task state, browser-reported events,
 * `/data` sizes, process/ffmpeg facts, and bounded tails of the s6 service
 * logs with credentials scrubbed. Device logs are opt-in via
 * `POST /api/system/diagnostics` with `{ deviceLogs: true }` (a mutation,
 * so session + CSRF apply) because fetching them spends requests on the
 * fragile NVR; the GET form never fetches them and ignores any
 * `?deviceLogs=1` parameter. `{ logs: false }` omits the service tails.
 */
export function registerDiagnosticsRoutes(
  app: FastifyInstance,
  deps: DiagnosticsDependencies,
): void {
  const handleDiagnostics = async (
    request: FastifyRequest,
    reply: FastifyReply,
    includeLogs: boolean,
    includeDeviceLogs: boolean,
  ) => {
    // The auth guard has already rejected unauthenticated requests, so
    // requireSession (which throws) is the assertion here, not a 401 branch.
    requireSession(request.session);
    const { config } = deps;

    const health = await deps.health.get().catch(() => null);

    const [go2rtc, thumbnails, tails, ffmpeg, version] = await Promise.all([
      deps.go2rtc
        .listStreams()
        .then((streams) => ({ reachable: true, streams: summarizeStreams(streams) }))
        .catch((error: unknown) => ({
          reachable: false,
          code:
            error instanceof Go2RtcError
              ? `http_${error.status}`
              : error instanceof Error
                ? error.name
                : 'unreachable',
        })),
      deps.thumbnailScheduler
        .snapshot()
        .then((snapshot) => ({
          state: snapshot.state,
          queueCount: snapshot.queueCount,
          active: snapshot.active,
          lastPass: snapshot.lastPass,
          diagnosis: snapshot.diagnosis,
          recordedActive: snapshot.recordedActive,
          held: snapshot.held,
          storageBytes: snapshot.storageBytes,
          updatedAt: snapshot.updatedAt,
        }))
        .catch(() => null),
      includeLogs
        ? Promise.all([
            ...['api', 'web', 'go2rtc'].map(async (service) => {
              const tail = await readTail(join(config.LOG_DIR, service, 'current'), 32 * 1024);
              return [service, tail === null ? { exists: false } : { exists: true, tail }] as const;
            }),
            readTail(join(config.LOG_DIR, 'supervisor.log'), 32 * 1024).then(
              (tail) =>
                ['supervisor', tail === null ? { exists: false } : { exists: true, tail }] as const,
            ),
          ]).then((entries) => Object.fromEntries(entries))
        : Promise.resolve(null),
      ffmpegVersion(config.FFMPEG_PATH),
      packageVersion(),
    ]);

    const exportsByStatus: Record<string, number> = {};
    for (const job of deps.exportQueue.list()) {
      exportsByStatus[job.status] = (exportsByStatus[job.status] ?? 0) + 1;
    }

    let deviceLogs: unknown = null;
    if (includeDeviceLogs && deps.logs && health?.clock?.deviceTime) {
      const endWall = wallClockFromIso(health.clock.deviceTime);
      if (endWall) {
        const endMs = Date.parse(`${endWall}Z`);
        const startWall = Number.isFinite(endMs)
          ? new Date(endMs - 24 * 60 * 60_000).toISOString().slice(0, 19)
          : endWall;
        deviceLogs = await deps.logs
          .search({ start: startWall, end: endWall, limit: 50 })
          .catch(() => null);
      }
    }

    const generatedAt = new Date().toISOString();
    reply.header('Cache-Control', 'private, no-store');
    reply.header(
      'Content-Disposition',
      `attachment; filename="diagnostics-${generatedAt.replace(/[-:]/g, '').slice(0, 15)}.json"`,
    );
    return reply.send({
      generatedAt,
      runtime: {
        apiVersion: version,
        node: process.version,
        uptimeSeconds: Math.round(process.uptime()),
        memory: process.memoryUsage(),
        eventLoopP99Ms: Math.round(eventLoop.percentile(99)) / 1_000_000,
        logLevel: config.LOG_LEVEL,
        healthPollSeconds: config.HEALTH_POLL_SECONDS,
        ffmpeg,
        ffmpegPath: config.FFMPEG_PATH,
      },
      health,
      transitions: deps.health.transitions(100),
      endpointFailures: deps.health.failureCountsSnapshot(),
      go2rtc,
      recordedSlot: {
        playbackBusy: deps.playbackMedia.isBusy?.() ?? false,
        playbackStreaming: deps.playbackMedia.isStreaming?.() ?? false,
        exportRunning: deps.exportQueue.isRunning(),
        snapshotsActive: deps.snapshotsActive?.() ?? 0,
        exportsByStatus,
      },
      thumbnails,
      clientEvents: deps.clientEvents.list(100),
      data: {
        auditBytes: await fileSize(config.AUDIT_LOG_PATH),
        auditRotatedBytes: await fileSize(`${config.AUDIT_LOG_PATH}.1`),
        exports: await dirSummary(config.EXPORT_DIR),
      },
      deviceLogs,
      logTails: tails,
    });
  };

  app.get('/api/system/diagnostics', async (request, reply) => {
    const query = request.query as { logs?: string } | undefined;
    // Deliberately no device-logs fetch on GET: it spends requests on the
    // NVR, so it is POST-only. Any `?deviceLogs=1` here is ignored.
    return handleDiagnostics(request, reply, query?.logs !== '0', false);
  });

  app.post('/api/system/diagnostics', async (request, reply) => {
    const body = (request.body ?? {}) as { deviceLogs?: unknown; logs?: unknown };
    return handleDiagnostics(request, reply, body.logs !== false, body.deviceLogs === true);
  });
}
