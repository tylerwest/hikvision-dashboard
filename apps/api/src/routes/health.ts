import type { FastifyInstance } from 'fastify';
import type { HealthService } from '../lib/health.js';

export function registerHealthRoutes(app: FastifyInstance, health: HealthService): void {
  app.get('/healthz', async (_request, reply) => {
    return reply.type('text/plain').send('ok');
  });

  // Liveness stays `/healthz`; readiness reports whether the NVR is reachable.
  app.get('/readyz', async (_request, reply) => {
    const document = await health.get();
    const ready = document.device !== null;
    return reply.code(ready ? 200 : 503).send({
      ready,
      checkedAt: document.checkedAt,
      reason: ready ? null : document.accountLock ? 'device_locked' : 'device_unreachable',
    });
  });

  app.get('/api/health', async (_request, reply) => {
    return reply.send(await health.get());
  });
}
