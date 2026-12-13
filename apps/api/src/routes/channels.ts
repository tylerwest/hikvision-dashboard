import type { FastifyInstance } from 'fastify';
import type { ChannelService } from '../lib/channels.js';

export function registerChannelRoutes(app: FastifyInstance, channels: ChannelService): void {
  app.get('/api/channels', async (request, reply) => {
    const query = request.query as { refresh?: unknown } | undefined;
    if (query?.refresh === '1') channels.invalidate();
    const list = await channels.describe();
    reply.header('Cache-Control', 'private, max-age=5');
    return reply.send(list);
  });
}
