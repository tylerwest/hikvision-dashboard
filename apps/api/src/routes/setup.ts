import type { FastifyInstance, FastifyReply } from 'fastify';
import { DeviceUnreachableError } from '../auth/device-auth.js';
import type { BaseConfig } from '../config.js';
import { publicDeviceConfig, readDeviceConfig } from '../config-store.js';
import { IsapiLockedError } from '../isapi/errors.js';
import {
  ConfigurationAuthError,
  ConfigurationService,
  connectionInputSchema,
  setupInputSchema,
} from '../setup/config-service.js';

export interface SetupRouteDependencies {
  base: BaseConfig;
  configPath: string;
  service: ConfigurationService;
}

const RATE_LIMIT = { max: 5, timeWindow: '1 minute' };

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
  if (error instanceof DeviceUnreachableError) {
    return reply.code(502).send({
      error: 'device_unreachable',
      message:
        'The NVR did not complete the sign-in check. Check that the device is reachable, then try again.',
    });
  }
  return reply.code(500).send({
    error: 'config_save_failed',
    message: 'Could not save the configuration on /data. Check the volume permissions.',
  });
}

/** Public first-run endpoints, registered only in setup mode. */
export function registerSetupRoutes(
  app: FastifyInstance,
  dependencies: SetupRouteDependencies,
): void {
  const { configPath, service } = dependencies;

  app.get('/api/setup', async () => {
    const stored = await readDeviceConfig(configPath);
    if (stored.status === 'ok') return { required: false };
    return {
      required: true,
      reason: stored.status === 'invalid' ? 'invalid_config' : 'missing',
      message:
        stored.status === 'invalid'
          ? 'The saved configuration is invalid. Enter the NVR settings again to replace it.'
          : null,
    };
  });

  app.post('/api/setup/test', { config: { rateLimit: RATE_LIMIT } }, async (request, reply) => {
    const stored = await readDeviceConfig(configPath);
    if (stored.status === 'ok') {
      return reply.code(409).send({ error: 'already_configured' });
    }
    const parsed = connectionInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(inputError(parsed.error));
    try {
      await service.test(parsed.data);
      return reply.send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/setup', { config: { rateLimit: RATE_LIMIT } }, async (request, reply) => {
    const stored = await readDeviceConfig(configPath);
    if (stored.status === 'ok') {
      return reply.code(409).send({ error: 'already_configured' });
    }
    const parsed = setupInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(inputError(parsed.error));
    try {
      const saved = await service.saveSetup(parsed.data);
      request.log.info({ host: saved.nvr.host }, 'first-run configuration saved');
      return reply.send({
        config: publicDeviceConfig(saved),
        restarting: true,
      });
    } catch (error) {
      request.log.warn(
        {
          reason: error instanceof Error ? error.name : 'unknown',
        },
        'first-run configuration failed',
      );
      return sendError(reply, error);
    }
  });
}

/** Public status endpoint for the ready app and the login/dashboard gates. */
export function registerSetupStatusRoute(app: FastifyInstance, configPath: string): void {
  app.get('/api/setup', async () => {
    const stored = await readDeviceConfig(configPath);
    return { required: stored.status !== 'ok' };
  });
}
