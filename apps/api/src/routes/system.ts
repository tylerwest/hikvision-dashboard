import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { HealthService } from '../lib/health.js';
import type { SystemNetwork, SystemService, SystemTime } from '../lib/system.js';
import { TIMEZONE_PRESETS } from '../lib/timezones.js';
import { buildWarnings } from '../lib/warnings.js';

const CACHE = 'private, max-age=15';
const WARNING_CACHE = 'private, max-age=10';

export function registerSystemRoutes(
  app: FastifyInstance,
  system: SystemService,
  health: HealthService,
  config: AppConfig,
): void {
  app.get('/api/system/info', async (_request, reply) => {
    const info = await system.info();
    reply.header('Cache-Control', CACHE);
    return reply.send({ ...info, address: config.NVR_HOST });
  });

  app.get('/api/system/time', async (_request, reply) => {
    reply.header('Cache-Control', CACHE);
    const time = await system.time();
    return reply.send({
      ...time,
      recommendedNtp: { hostName: config.NTP_SERVER, portNo: config.NTP_PORT },
    });
  });

  app.get('/api/system/timezones', async (_request, reply) => {
    reply.header('Cache-Control', CACHE);
    return reply.send(TIMEZONE_PRESETS);
  });

  app.get('/api/system/network', async (_request, reply) => {
    const network = await system.network();
    reply.header('Cache-Control', CACHE);
    return reply.send(network);
  });

  app.get('/api/system/storage', async (_request, reply) => {
    reply.header('Cache-Control', CACHE);
    return reply.send(await system.storage());
  });

  app.get('/api/system/users', async (_request, reply) => {
    reply.header('Cache-Control', CACHE);
    return reply.send(await system.users());
  });

  app.get('/api/system/throughput', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return reply.send({
      networkRxBytesPerSecond: health.sampleThroughput(),
      sampledAt: new Date().toISOString(),
    });
  });

  app.get('/api/warnings', async (_request, reply) => {
    const [healthResult, networkResult, timeResult] = await Promise.allSettled([
      health.get(),
      system.network(),
      system.time(),
    ]);

    reply.header('Cache-Control', WARNING_CACHE);
    return reply.send(
      buildWarnings({
        health: fulfilled(healthResult),
        network: fulfilled<SystemNetwork>(networkResult),
        time: fulfilled<SystemTime>(timeResult),
        nowMs: Date.now(),
      }),
    );
  });
}

function fulfilled<T>(result: PromiseSettledResult<T>): T | undefined {
  return result.status === 'fulfilled' ? result.value : undefined;
}
