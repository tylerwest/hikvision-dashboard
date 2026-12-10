import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { LiveViewRegistry } from '../lib/live-view.js';

const bodySchema = z.object({
  id: z.string().min(1).max(64),
  active: z.boolean(),
});

/** Dashboard tabs announce live playback so previews can yield the device. */
export function registerLiveViewRoutes(app: FastifyInstance, registry: LiveViewRegistry): void {
  app.post('/api/live-view', async (request, reply) => {
    const body = bodySchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    registry.set(body.data.id, body.data.active);
    return reply.code(204).send();
  });
}
