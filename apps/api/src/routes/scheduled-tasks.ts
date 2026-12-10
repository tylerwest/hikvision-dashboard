import type { FastifyInstance } from 'fastify';
import type { ThumbnailScheduler } from '../jobs/thumbnail-scheduler.js';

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
}
