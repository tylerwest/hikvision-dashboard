import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BaseConfig } from '../config.js';
import { publicDeviceConfig } from '../config-store.js';
import { IsapiLockedError } from '../isapi/errors.js';
import {
  ConfigurationAuthError,
  ConfigurationService,
  connectionInputSchema,
} from '../setup/config-service.js';

export interface ConfigRouteDependencies {
  base: BaseConfig;
  service: ConfigurationService;
}

function inputError(error: { issues: { path: PropertyKey[]; message: string }[] }) {
  return {
    error: 'invalid_request',
    message: 'Check the highlighted settings.',
    fields: error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  };
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof IsapiLockedError) {
    return reply
      .header('Retry-After', String(error.retryAfterSeconds))
      .code(423)
      .send({ error: 'device_locked', retryAfterSeconds: error.retryAfterSeconds });
  }
  if (error instanceof ConfigurationAuthError) {
    return reply.code(401).send({
      error: 'invalid_credentials',
      message: 'The NVR rejected these credentials. Check the address, user, and password.',
    });
  }
  return reply.code(500).send({
    error: 'config_save_failed',
    message: 'Could not save the configuration on /data. Check the volume permissions.',
  });
}

/** Authenticated configuration endpoints for the ready app. */
export function registerConfigRoutes(
  app: FastifyInstance,
  dependencies: ConfigRouteDependencies,
): void {
  const { base, service } = dependencies;

  app.get('/api/config', async (_request, reply) => {
    const current = await service.current();
    if (!current) {
      return reply.code(500).send({
        error: 'config_missing',
        message: 'The stored configuration could not be read. Restart the container.',
      });
    }
    return reply.send({
      config: publicDeviceConfig(current),
      deployment: {
        configPath: base.CONFIG_PATH,
        apiPort: base.PORT,
        go2rtcUrl: base.GO2RTC_URL,
        exportDir: base.EXPORT_DIR,
        auditLogPath: base.AUDIT_LOG_PATH,
        nodeEnv: base.NODE_ENV,
      },
    });
  });

  app.post(
    '/api/config/test',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = connectionInputSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send(inputError(parsed.error));
      try {
        const stored = await service.current();
        await service.test(parsed.data, stored ?? undefined);
        return reply.send({ ok: true });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.put(
    '/api/config',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = connectionInputSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send(inputError(parsed.error));
      try {
        const saved = await service.saveUpdate(parsed.data);
        request.log.info({ host: saved.nvr.host }, 'configuration saved');
        return reply.send({
          config: publicDeviceConfig(saved),
          restarting: true,
        });
      } catch (error) {
        request.log.warn(
          { reason: error instanceof Error ? error.name : 'unknown' },
          'configuration save failed',
        );
        return sendError(reply, error);
      }
    },
  );
}
