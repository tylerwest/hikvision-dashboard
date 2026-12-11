import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerCsrfProtection } from './auth/csrf.js';
import type { BaseConfig } from './config.js';
import { loggerOptions } from './lib/logger.js';
import { registerSecurityPlugins } from './plugins/security.js';
import { registerSetupRoutes } from './routes/setup.js';
import { ConfigurationService } from './setup/config-service.js';

export interface BuildSetupAppOptions {
  reason: 'missing' | 'invalid_config';
  configPath: string;
  logger?: boolean;
  service?: ConfigurationService;
}

export interface SetupApp {
  app: FastifyInstance;
}

/**
 * Minimal API in first-run mode. It deliberately creates no ISAPI client,
 * go2rtc sync, audit store, or device routes: there is nothing to refresh yet
 * and the dashboard must not show a fake device.
 */
export function buildSetupApp(base: BaseConfig, options: BuildSetupAppOptions): SetupApp {
  const app = Fastify({
    genReqId: () => randomUUID(),
    logger:
      options.logger === false
        ? false
        : (loggerOptions(
            base.LOG_LEVEL,
            base.NODE_ENV !== 'production',
          ) as FastifyServerOptions['logger']),
  }) as unknown as FastifyInstance;

  registerSecurityPlugins(app, base);
  registerCsrfProtection(app, base);

  app.get('/healthz', async (_request, reply) => reply.type('text/plain').send('ok'));

  app.get('/readyz', async (_request, reply) =>
    reply.code(503).send({ ready: false, reason: 'setup_required' }),
  );

  app.get('/api/session', async (_request, reply) =>
    reply.code(503).send({
      error: 'setup_required',
      message: 'Finish first-run setup before signing in.',
    }),
  );

  const service =
    options.service ??
    new ConfigurationService({
      base,
      configPath: options.configPath,
      logger: app.log,
    });

  registerSetupRoutes(app, {
    base,
    configPath: options.configPath,
    service,
  });

  app.setErrorHandler((error, request, reply) => {
    request.log.error({ err: error }, 'unhandled setup request error');
    return reply
      .code(500)
      .send({ error: 'internal_error', message: 'An internal error occurred.' });
  });

  app.log.info(
    { reason: options.reason, configPath: options.configPath },
    'setup required; open /setup',
  );

  return { app };
}
