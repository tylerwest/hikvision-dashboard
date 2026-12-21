import type { FastifyInstance } from 'fastify';
import { Agent } from 'undici';
import type { AuditStore } from './audit/store.js';
import { JsonlAuditStore } from './audit/store.js';
import { recordDeviceRestart } from './audit/lifecycle.js';
import { createDeviceAuthenticator } from './auth/device-auth.js';
import { LoginRateLimiter } from './auth/rate-limit.js';
import { InMemorySessionStore, type SessionStore } from './auth/session-store.js';
import type { AppConfig } from './config.js';
import { IsapiClient } from './isapi/client.js';
import { DeviceLogService, type LogClient } from './isapi/logs.js';
import type { RecordingClient } from './isapi/recordings.js';
import { RecordingsService } from './isapi/recordings.js';
import type { SegmentDownloadClient, SegmentDownloader } from './jobs/download.js';
import { IsapiSegmentDownloader } from './jobs/download.js';
import type { FrameExtractor, ExportRunner } from './jobs/ffmpeg.js';
import { FfmpegExportRunner, FfmpegFrameExtractor } from './jobs/ffmpeg.js';
import { ExportQueue } from './jobs/export-queue.js';
import {
  PlaybackMediaService,
  type PlaybackDownloadClient,
  type PlaybackMedia,
} from './jobs/playback-media.js';
import { ThumbnailIndexService, type Thumbnails } from './jobs/thumbnail-index.js';
import { ThumbnailScheduler } from './jobs/thumbnail-scheduler.js';
import { ChannelService, type LiveClient } from './lib/channels.js';
import { ClientEventsStore } from './lib/client-events.js';
import { Go2RtcClient } from './lib/go2rtc.js';
import { HealthService } from './lib/health.js';
import { LiveStreamsService } from './lib/live.js';
import { PlaybackService } from './lib/playback.js';
import { SystemService } from './lib/system.js';
import type { WriteClient } from './write/update-isapi.js';

/** Service instances that a caller may replace in tests. */
export interface ServiceOverrides {
  client?: LiveClient;
  healthService?: HealthService;
  channelService?: ChannelService;
  systemService?: SystemService;
  logsService?: DeviceLogService;
  go2rtc?: Go2RtcClient;
  liveStreams?: LiveStreamsService;
  recordings?: RecordingsService;
  playbackService?: PlaybackService;
  playbackMedia?: PlaybackMedia;
  playbackThumbnails?: Thumbnails;
  thumbnailScheduler?: ThumbnailScheduler;
  exportQueue?: ExportQueue;
  exportRunner?: ExportRunner;
  segmentDownloader?: SegmentDownloader;
  frameExtractor?: FrameExtractor;
  sessionStore?: SessionStore;
  loginLimiter?: LoginRateLimiter;
  auditStore?: AuditStore;
  authenticate?: (username: string, password: string) => Promise<boolean>;
  clientEvents?: ClientEventsStore;
  now?: () => number;
}

export interface AppServices {
  client: LiveClient;
  health: HealthService;
  channels: ChannelService;
  system: SystemService;
  logs: DeviceLogService;
  go2rtc: Go2RtcClient;
  live: LiveStreamsService;
  recordings: RecordingsService;
  playback: PlaybackService;
  playbackMedia: PlaybackMedia;
  playbackThumbnails: Thumbnails;
  thumbnailScheduler: ThumbnailScheduler;
  /** Live preview retention; the Configuration pane updates it in place. */
  thumbnailPolicy: { retentionDays: number };
  /**
   * Live download bandwidth policy (total cap and background share); the
   * Configuration pane updates this same object in place, and thumbnail
   * downloads read it through a getter at the start of each pass.
   */
  bandwidthPolicy: { maxMbPerSecond: number; backgroundPercent: number };
  exportQueue: ExportQueue;
  frameExtractor: FrameExtractor;
  /**
   * True while the device is busy for background work: a recorded-slot
   * holder (playback or snapshot) or a running export. Live consumers are
   * probed separately by the thumbnail scheduler.
   */
  recordedBusy: () => boolean;
  /** Snapshots in flight right now (diagnostics slot view). */
  snapshotsActive: () => number;
  writeClient: WriteClient;
  clientEvents: ClientEventsStore;
  /** Server-side health poll timer; undefined while `HEALTH_POLL_SECONDS` is 0. */
  healthPoll: NodeJS.Timeout | undefined;
  sessions: SessionStore;
  sessionSweep: NodeJS.Timeout;
  loginLimiter: LoginRateLimiter;
  authenticate: (username: string, password: string) => Promise<boolean>;
  audit: AuditStore;
}

/**
 * Build the service graph once. Route registration and shutdown order live in
 * `buildApp`; this function owns only construction and the boot-time probes.
 */
export function createServices(
  app: FastifyInstance,
  config: AppConfig,
  options: ServiceOverrides = {},
): AppServices {
  const isapiLog = app.log.child({ component: 'isapi' });
  const go2rtcLog = app.log.child({ component: 'go2rtc' });
  const healthLog = app.log.child({ component: 'health' });
  const ffmpegLog = app.log.child({ component: 'ffmpeg' });
  const liveGateLog = app.log.child({ component: 'live-gate' });
  const now = options.now ?? Date.now;
  // Built before health so the reboot callback can write device.restart rows.
  const audit =
    options.auditStore ??
    new JsonlAuditStore({
      path: config.AUDIT_LOG_PATH,
      now,
      maxBytes: config.AUDIT_MAX_BYTES,
    });
  const client =
    options.client ??
    new IsapiClient({
      host: config.NVR_HOST,
      port: config.NVR_HTTP_PORT,
      user: config.NVR_USER,
      pass: config.NVR_PASS,
      logger: isapiLog,
    });

  // Export downloads hold one ISAPI socket open for the whole segment. Give
  // them their own two-socket pool so a long download does not queue behind
  // it, while health, channels, and searches keep the single socket above.
  const downloadClient =
    options.client ??
    new IsapiClient({
      host: config.NVR_HOST,
      port: config.NVR_HTTP_PORT,
      user: config.NVR_USER,
      pass: config.NVR_PASS,
      logger: isapiLog,
      dispatcher: new Agent({ connections: 2, pipelining: 0 }),
    });

  const channels = options.channelService ?? new ChannelService(client);
  const system = options.systemService ?? new SystemService(client);
  const logs =
    options.logsService ?? new DeviceLogService({ client: client as unknown as LogClient });
  const go2rtc =
    options.go2rtc ??
    new Go2RtcClient({
      url: config.GO2RTC_URL,
      logger: go2rtcLog,
    });

  const live =
    options.liveStreams ??
    new LiveStreamsService({
      channels,
      go2rtc,
      config,
      logger: app.log.child({ component: 'live' }),
    });

  // The media plane is independent of the NVR: health reports it separately so
  // a working device with a dead go2rtc cannot look healthy. Health also owns
  // the device-recovery signal: an NVR reboot leaves go2rtc's producers dead,
  // so the first healthy poll after a degraded one rebuilds the live sources
  // instead of waiting for the five-minute sync.
  const health =
    options.healthService ??
    new HealthService(client, {
      logger: healthLog,
      mediaCheck: () => go2rtc.probeStreams(),
      onRecovered: () => {
        void live.reconnect('device recovered');
      },
      // Fire-and-forget: an unwritable audit log must not fail health polling.
      onReboot: ({ before, after }) => recordDeviceRestart(audit, { before, after }, healthLog),
    });

  // Optional server-side poll so transitions are observed and logged while
  // no browser is open. Off by default: it spends read-only ISAPI requests.
  let healthPoll: NodeJS.Timeout | undefined;
  if (config.HEALTH_POLL_SECONDS > 0) {
    healthPoll = setInterval(() => {
      void health.get().catch(() => undefined);
    }, config.HEALTH_POLL_SECONDS * 1_000);
    healthPoll.unref?.();
  }

  const recordings =
    options.recordings ??
    new RecordingsService({
      client: client as unknown as RecordingClient,
      // Late binding: recordings is built before playbackThumbnails below,
      // but the checker runs only at search time, after both exist.
      corruptChecker: (segment) => playbackThumbnails.isCorruptSegment(segment),
    });
  const playback =
    options.playbackService ??
    new PlaybackService({
      config,
      logger: app.log.child({ component: 'playback' }),
    });
  // Operator-owned preview policy; System → Configuration can change it at runtime.
  const thumbnailPolicy = { retentionDays: config.THUMBNAIL_RETENTION_DAYS };
  // Operator-owned bandwidth policy; mutated in place by the config route so
  // the thumbnail download getter below sees new values without a restart.
  const bandwidthPolicy = {
    maxMbPerSecond: config.BANDWIDTH_MAX_MB_PER_SECOND,
    backgroundPercent: config.BANDWIDTH_BACKGROUND_PERCENT,
  };
  // Snapshots in flight right now; they hold the recorded slot.
  let snapshotsActive = 0;
  // Recorded slot busy: playback or a snapshot holds the device's single
  // recorded RTSP slot. Exports (IMKH) and live view do not use this slot.
  // Playback counts from the moment it opens until it stops — a paused
  // player still holds the device session, so frame activity alone must
  // not free the slot.
  // Late binding: these closures run after construction; constructors must not call them synchronously.
  // A cache playback reads only disk, so background previews may keep using
  // the device while the operator watches a cached segment.
  const slotBusy = () =>
    ((playbackMedia.isBusy?.() ?? false) && playbackMedia.usesDevice?.() !== false) ||
    snapshotsActive > 0;
  // Device busy for background work (sync part): slot holders plus a
  // running export. Live consumers are probed separately by the scheduler.
  const backgroundBusy = () => slotBusy() || exportQueue.isRunning();
  /** Compat name for `backgroundBusy`; see {@link AppServices.recordedBusy}. */
  const recordedBusy = backgroundBusy;
  const playbackThumbnails: Thumbnails =
    options.playbackThumbnails ??
    new ThumbnailIndexService({
      config,
      client: downloadClient as unknown as SegmentDownloadClient,
      ffmpegPath: config.FFMPEG_PATH,
      dir: config.THUMBNAIL_DIR,
      cacheBytes: config.THUMBNAIL_CACHE_BYTES,
      retentionDays: () => thumbnailPolicy.retentionDays,
      downloadBytesPerSecond: () =>
        Math.round(
          ((bandwidthPolicy.maxMbPerSecond * bandwidthPolicy.backgroundPercent) / 100) * 1_000_000,
        ),
      logger: app.log.child({ component: 'thumbnails' }),
      isDeviceBusy: backgroundBusy,
    });
  const playbackMedia: PlaybackMedia =
    options.playbackMedia ??
    new PlaybackMediaService({
      config,
      ffmpegPath: config.FFMPEG_PATH,
      downloadClient: downloadClient as unknown as PlaybackDownloadClient,
      segmentCache: playbackThumbnails,
      logger: app.log.child({ component: 'playback-media' }),
      // Resource policy only: a preview pass must not sit in front of the
      // player's stream. Exports are IMKH and do not use the recorded slot,
      // so playback never cancels a running export.
      beforeOpen: async () => {
        await playbackThumbnails.cancel();
      },
      onIdle: () => {
        thumbnailScheduler.kick();
      },
    });
  const exportRunner =
    options.exportRunner ??
    new FfmpegExportRunner({ ffmpegPath: config.FFMPEG_PATH, logger: ffmpegLog });
  const segmentDownloader =
    options.segmentDownloader ??
    new IsapiSegmentDownloader({
      client: downloadClient as unknown as SegmentDownloadClient,
    });
  const exportQueue =
    options.exportQueue ??
    new ExportQueue({
      config,
      runner: exportRunner,
      downloader: segmentDownloader,
      // Exports no longer use the recorded slot, so there is no slot wait;
      // cancelling an in-flight thumbnail pass is resource priority only
      // (user export > background previews).
      beforeRun: async () => {
        await playbackThumbnails.cancel();
      },
      onIdle: () => {
        thumbnailScheduler.kick();
      },
      logger: app.log.child({ component: 'exports' }),
      maxDurationSeconds: config.EXPORT_MAX_MINUTES * 60,
      maxBytes: config.EXPORT_MAX_BYTES,
      ttlMs: config.EXPORT_TTL_MS,
    });
  const baseFrameExtractor =
    options.frameExtractor ??
    new FfmpegFrameExtractor({ ffmpegPath: config.FFMPEG_PATH, logger: ffmpegLog });
  const frameExtractor: FrameExtractor = {
    extract: async (extractionOptions) => {
      // Tier 2 serializes on the recorded slot only: a snapshot (RTSP)
      // contends with playback and other snapshots, but a running IMKH
      // export does not use the slot and does not block it. Failing fast
      // keeps the route's honest `502` instead of a long hang.
      if (slotBusy()) {
        throw new Error('recorded slot busy');
      }
      snapshotsActive += 1;
      try {
        return await baseFrameExtractor.extract(extractionOptions);
      } finally {
        snapshotsActive -= 1;
        thumbnailScheduler.kick();
      }
    },
  };
  const clientEvents = options.clientEvents ?? new ClientEventsStore({ now });
  let lastLiveGateSignature: string | null = null;
  let lastLiveGateActive = false;
  const thumbnailScheduler =
    options.thumbnailScheduler ??
    new ThumbnailScheduler({
      config,
      thumbnails: playbackThumbnails,
      channels: { list: () => channels.list() },
      recordings: { search: (channel, start, end) => recordings.search(channel, start, end) },
      recordedBusy: backgroundBusy,
      // A viewer counts as live-active when (a) go2rtc has a consumer, OR
      // (b) the client-events store's incrementally held wanted state says
      // the viewer is still on the live page: navigation, visibility, page
      // leave, and heartbeats are applied in order as events arrive, and the
      // held state stays wanted only while fresh (LIVE_WANTED_TTL_MS) and
      // survives eviction of the page.view that set it from the bounded ring.
      // Consumer count alone cannot see a
      // waiting viewer: while a thumbnail download is open the device
      // fast-rejects a tile's RTSP SETUP, so the tile never becomes a
      // consumer — (b) is the waiting signal, and a blocked-SETUP tile still
      // counts because the view+visible state alone says wanted. Events are
      // always stored in the ring first (store.add runs before the log-level
      // branch in the client-events route; page.view is only debug-logged),
      // so this read works at any log level. probeStreams never throws (it
      // returns reachable:false without streams when go2rtc is down).
      liveActive: async () => {
        const streams = (await go2rtc.probeStreams(1_500)).streams;
        const consumerStreams = (streams ?? [])
          .filter((stream) => stream.consumers > 0)
          .map((stream) => `${stream.name} (${stream.consumers})`)
          .sort();
        const holders = clientEvents.liveWantedHolders();
        const active = consumerStreams.length > 0 || clientEvents.liveWanted();
        const signature = JSON.stringify({ consumerStreams, holders });
        if (signature !== lastLiveGateSignature) {
          const acquired = active && !lastLiveGateActive;
          const released = !active && lastLiveGateActive;
          lastLiveGateSignature = signature;
          lastLiveGateActive = active;
          if (acquired) {
            liveGateLog.info(
              { holders, streams: consumerStreams },
              'live view pause lock acquired',
            );
          } else if (released) {
            liveGateLog.info(
              { holders, streams: consumerStreams },
              'live view pause lock released',
            );
          } else if (active) {
            liveGateLog.info(
              { holders, streams: consumerStreams },
              'live view pause lock holders changed',
            );
          }
        }
        return active;
      },
      // Previews run from boot; the operator can pause them from System →
      // Tasks. Discovery waits for an idle device and a fresh container stays
      // quiet while live view is wanted.
      retentionDays: () => thumbnailPolicy.retentionDays,
      deviceTime: async () => {
        const document = await health.get();
        return document.clock?.deviceTime ?? null;
      },
      logger: app.log.child({ component: 'thumbnails' }),
    });
  // Pruning needs the device wall clock; the scheduler's first tick supplies it.
  void playbackThumbnails
    .reconcile()
    .then(() => thumbnailScheduler.start())
    .catch(() => thumbnailScheduler.start());

  const sessions = options.sessionStore ?? new InMemorySessionStore({ now });
  // Bound the in-memory session map: expired entries are otherwise only
  // removed when their sid is touched. Unref'd so it never keeps a test or a
  // shutting-down process alive.
  const sessionSweep = setInterval(() => {
    void sessions.sweep();
  }, 10 * 60_000);
  sessionSweep.unref();
  const loginLimiter =
    options.loginLimiter ?? new LoginRateLimiter({ now, ipLimit: config.LOGIN_IP_LIMIT });
  const authenticate =
    options.authenticate ??
    createDeviceAuthenticator(config, {
      logger: app.log.child({ component: 'device-auth' }),
    });

  return {
    client,
    health,
    channels,
    system,
    logs,
    go2rtc,
    live,
    recordings,
    playback,
    playbackMedia,
    playbackThumbnails,
    thumbnailScheduler,
    thumbnailPolicy,
    bandwidthPolicy,
    exportQueue,
    frameExtractor,
    recordedBusy,
    snapshotsActive: () => snapshotsActive,
    writeClient: client as unknown as WriteClient,
    clientEvents,
    healthPoll,
    sessions,
    sessionSweep,
    loginLimiter,
    authenticate,
    audit,
  };
}
