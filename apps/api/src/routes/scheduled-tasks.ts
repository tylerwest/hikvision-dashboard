import type { FastifyInstance } from 'fastify';
import type { ThumbnailScheduler } from '../jobs/thumbnail-scheduler.js';
import { requireAdmin } from '../write/admin.js';

/** Operator view of the background thumbnail task. */
export function registerScheduledTaskRoutes(
  app: FastifyInstance,
  scheduler: ThumbnailScheduler,
): void {
  app.get('/api/scheduled-tasks', async (_request, reply) => {
    const snapshot = await scheduler.snapshot();
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(snapshot);
  });

  app.post('/api/scheduled-tasks/pause', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    scheduler.pause();
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(await scheduler.snapshot());
  });

  app.post('/api/scheduled-tasks/resume', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    scheduler.resume();
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(await scheduler.snapshot());
  });
}
