import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Logger } from 'pino';
import { registerAuditRoutes } from './audit/routes.js';
import { registerAuthGuard } from './auth/guard.js';
import { registerCsrfProtection } from './auth/csrf.js';
import type { AppConfig } from './config.js';
import { IsapiError } from './isapi/errors.js';
import type { ClientEventsStore } from './lib/client-events.js';
import { loggerOptions } from './lib/logger.js';
import type { NtpProbeResult } from './lib/ntp.js';
import { registerSecurityPlugins } from './plugins/security.js';
import { registerClientEventRoutes } from './routes/client-events.js';
import { registerChannelWriteRoutes } from './routes/channel-write.js';
import { registerChannelRoutes } from './routes/channels.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerDiagnosticsRoutes } from './routes/diagnostics.js';
import { registerEditorWriteRoutes } from './routes/editor-write.js';
import { registerEventRoutes } from './routes/events.js';
import { registerExportRoutes } from './routes/exports.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerDeviceLogRoutes } from './routes/logs.js';
import { registerPlaybackRoutes } from './routes/playback.js';
import { registerRecordingPlanRoutes } from './routes/recording-plan.js';
import { registerRecordingRoutes } from './routes/recordings.js';
import { registerScheduledTaskRoutes } from './routes/scheduled-tasks.js';
import { registerSessionRoutes } from './routes/session.js';
import { registerSetupStatusRoute } from './routes/setup.js';
import { registerSnapshotRoutes } from './routes/snapshot.js';
import { registerStreamRoutes } from './routes/streams.js';
import { registerSystemWriteRoutes } from './routes/system-write.js';
import { registerSystemRoutes } from './routes/system.js';
import { createServices, type ServiceOverrides } from './services.js';
import { ConfigurationService } from './setup/config-service.js';
import { EditorScaleError } from './lib/editors.js';
import { WriteConflictError, WriteVerificationError } from './write/update-isapi.js';
import { ValidationError } from './write/validate.js';

export interface BuildAppOptions extends ServiceOverrides {
  /** Injectable configuration service, mainly for tests. */
  configurationService?: ConfigurationService;
  logger?: boolean;
  /** Inject a pre-built pino logger, primarily for log-leak regression tests. */
  loggerInstance?: Logger;
  loginFailureDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  ntpProbe?: (host: string, port: number) => Promise<NtpProbeResult>;
}

export interface BuiltApp {
  app: FastifyInstance;
  health: ReturnType<typeof createServices>['health'];
  client: ReturnType<typeof createServices>['client'];
  channels: ReturnType<typeof createServices>['channels'];
  system: ReturnType<typeof createServices>['system'];
  logs: ReturnType<typeof createServices>['logs'];
  go2rtc: ReturnType<typeof createServices>['go2rtc'];
  live: ReturnType<typeof createServices>['live'];
  recordings: ReturnType<typeof createServices>['recordings'];
  playback: ReturnType<typeof createServices>['playback'];
  playbackMedia: ReturnType<typeof createServices>['playbackMedia'];
  thumbnailScheduler: ReturnType<typeof createServices>['thumbnailScheduler'];
  exportQueue: ReturnType<typeof createServices>['exportQueue'];
  sessions: ReturnType<typeof createServices>['sessions'];
  loginLimiter: ReturnType<typeof createServices>['loginLimiter'];
  audit: ReturnType<typeof createServices>['audit'];
  clientEvents: ClientEventsStore;
}

export function buildApp(config: AppConfig, options: BuildAppOptions = {}): BuiltApp {
  const app = Fastify(
    options.loggerInstance
      ? { loggerInstance: options.loggerInstance }
      : {
          genReqId: () => randomUUID(),
          logger:
            options.logger === false
              ? false
              : (loggerOptions(
                  config.LOG_LEVEL,
                  config.NODE_ENV !== 'production',
                ) as FastifyServerOptions['logger']),
        },
  ) as unknown as FastifyInstance;

  const {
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
    snapshotsActive,
    writeClient,
    sessions,
    sessionSweep,
    loginLimiter,
    authenticate,
    audit,
    clientEvents,
    healthPoll,
  } = createServices(app, config, options);

  registerSecurityPlugins(app, config);
  registerAuthGuard(app, { store: sessions, config });
  registerCsrfProtection(app, config);

  registerSessionRoutes(app, {
    store: sessions,
    config,
    authenticate,
    limiter: loginLimiter,
    failureDelayMs: options.loginFailureDelayMs,
    sleep: options.sleep,
  });
  registerSetupStatusRoute(app, config.CONFIG_PATH);
  registerConfigRoutes(app, {
    base: config,
    service:
      options.configurationService ??
      new ConfigurationService({
        base: config,
        configPath: config.CONFIG_PATH,
        logger: app.log,
      }),
    thumbnailPolicy,
    bandwidthPolicy,
    onThumbnailRetention: () => thumbnailScheduler.retentionChanged(),
  });
  registerHealthRoutes(app, health);
  registerChannelRoutes(app, channels);
  registerSystemRoutes(app, system, health, config);
  registerDeviceLogRoutes(app, { logs, health });
  registerClientEventRoutes(app, { store: clientEvents });
  registerDiagnosticsRoutes(app, {
    health,
    clientEvents,
    go2rtc,
    playbackMedia,
    exportQueue,
    thumbnailScheduler,
    snapshotsActive,
    logs,
    config,
  });
  registerStreamRoutes(app, config);
  registerSnapshotRoutes(app, { channels, client });
  registerRecordingRoutes(app, {
    recordings,
    config,
    frameExtractor,
    thumbnails: playbackThumbnails,
    isRecordedSlotBusy: recordedBusy,
  });
  registerPlaybackRoutes(app, playback, playbackMedia, playbackThumbnails);
  registerScheduledTaskRoutes(app, thumbnailScheduler);
  registerExportRoutes(app, exportQueue);
  registerAuditRoutes(app, audit);
  registerSystemWriteRoutes(app, {
    client: writeClient,
    audit,
    system,
    ...(options.ntpProbe ? { probeNtp: options.ntpProbe } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  registerChannelWriteRoutes(app, { client: writeClient, audit, channels });
  registerRecordingPlanRoutes(app, { client: writeClient, audit, channels });
  registerEditorWriteRoutes(app, { client: writeClient, audit });
  registerEventRoutes(app, { recordings, health, now: options.now });

  app.addHook('onClose', async () => {
    clearInterval(sessionSweep);
    if (healthPoll) clearInterval(healthPoll);
    live.stopPeriodic();
    thumbnailScheduler.stop();
    exportQueue.cancelAll();
    // Await the bounded shutdowns before returning: the process must not
    // exit while a thumbnail or playback ffmpeg is still running. Both
    // callees escalate SIGTERM -> SIGKILL with a grace window,
    // so neither await can hang shutdown indefinitely.
    await Promise.allSettled([
      playbackThumbnails.cancel(),
      playbackMedia.stopActive?.() ?? Promise.resolve(),
    ]);
    playbackMedia.cancelAll();
    await playback.stopAll();
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ValidationError) {
      return reply.code(400).send({ error: error.code, message: error.message });
    }
    if (error instanceof EditorScaleError) {
      return reply.code(422).send({ error: error.code, message: error.message });
    }
    if (error instanceof WriteConflictError) {
      return reply.code(409).send({ error: error.code, message: error.message });
    }
    if (error instanceof WriteVerificationError) {
      return reply.code(502).send({ error: error.code, message: error.message });
    }
    if (error instanceof IsapiError) {
      request.log.warn({ code: error.code, message: error.message }, 'isapi request failed');
      return reply.code(502).send({ error: error.code, message: error.userMessage });
    }

    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : undefined;
    if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
      // CSRF failures and malformed request bodies land here. Never echo the
      // request body; it may contain a submitted password on the login route.
      const code =
        statusCode === 403
          ? 'csrf_invalid'
          : statusCode === 429
            ? 'rate_limited'
            : 'request_invalid';
      request.log.warn(
        {
          statusCode,
          errorCode:
            typeof (error as { code?: unknown }).code === 'string'
              ? (error as { code: string }).code
              : undefined,
        },
        'request rejected',
      );
      return reply.code(statusCode).send({
        error: code,
        message: statusCode === 403 ? 'Invalid or missing CSRF token.' : 'Invalid request.',
      });
    }

    request.log.error({ err: error }, 'unhandled request error');
    return reply
      .code(500)
      .send({ error: 'internal_error', message: 'An internal error occurred.' });
  });

  return {
    app,
    health,
    client,
    channels,
    system,
    logs,
    go2rtc,
    live,
    recordings,
    playback,
    playbackMedia,
    thumbnailScheduler,
    exportQueue,
    sessions,
    loginLimiter,
    audit,
    clientEvents,
  };
}
