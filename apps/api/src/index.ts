import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { startConfigured } from './boot.js';
import { loadBaseConfig, loadEnvFiles } from './config.js';
import { resolveRuntimeConfig } from './config-store.js';
import { buildSetupApp } from './setup-app.js';

async function main(): Promise<void> {
  loadEnvFiles();
  const base = loadBaseConfig();
  const resolved = await resolveRuntimeConfig(base, base.CONFIG_PATH);

  const shutdown = async (app: FastifyInstance, signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    process.exit(0);
  };

  if (resolved.mode === 'setup') {
    const { app } = buildSetupApp(base, {
      reason: resolved.reason,
      configPath: base.CONFIG_PATH,
    });
    process.once('SIGINT', () => void shutdown(app, 'SIGINT'));
    process.once('SIGTERM', () => void shutdown(app, 'SIGTERM'));
    await app.listen({ host: '0.0.0.0', port: base.PORT });
    return;
  }

  const { app, live, audit } = buildApp(resolved.config);
  process.once('SIGINT', () => void shutdown(app, 'SIGINT'));
  process.once('SIGTERM', () => void shutdown(app, 'SIGTERM'));

  // Listen first, then record the restart. Fire-and-forget: an unwritable
  // audit log must never block the boot.
  await startConfigured({ app, audit, live, port: resolved.config.PORT });

  app.log.info(
    {
      mode: 'configured',
      port: resolved.config.PORT,
      logLevel: resolved.config.LOG_LEVEL,
      healthPollSeconds: resolved.config.HEALTH_POLL_SECONDS,
      node: process.version,
      nvrHost: resolved.config.NVR_HOST,
      nvrHttpPort: resolved.config.NVR_HTTP_PORT,
      nvrRtspPort: resolved.config.NVR_RTSP_PORT,
      go2rtcUrl: resolved.config.GO2RTC_URL,
      ffmpegPath: resolved.config.FFMPEG_PATH,
    },
    'runtime configuration',
  );

  if (resolved.seededFromEnv) {
    app.log.warn(
      { configPath: base.CONFIG_PATH },
      'seeded /data/config.json from legacy NVR environment variables',
    );
  }

  // The dashboard must boot and stay up even when go2rtc or the NVR is down.
  // The service syncs immediately and retries with backoff, so the process
  // supervisor never needs to order go2rtc before the API.
  live.startPeriodic();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
