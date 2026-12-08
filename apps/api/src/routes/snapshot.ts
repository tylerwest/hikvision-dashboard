import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ChannelService, LiveClient } from '../lib/channels.js';

const paramsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const querySchema = z.object({
  width: z.coerce.number().int().min(1).max(8192).default(1920),
  height: z.coerce.number().int().min(1).max(8192).default(1080),
});

export interface SnapshotRouteDependencies {
  channels: ChannelService;
  client: LiveClient;
}

export function registerSnapshotRoutes(
  app: FastifyInstance,
  dependencies: SnapshotRouteDependencies,
): void {
  app.get('/api/channels/:id/snapshot', async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const query = querySchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const channel = await dependencies.channels.get(params.data.id);
    if (!channel) {
      return reply.code(404).send({ error: 'channel_not_found' });
    }
    if (!channel.online) {
      return reply.code(404).send({ error: 'channel_offline' });
    }

    const deviceStreamId = channel.streamIds[0];
    if (deviceStreamId === undefined) {
      return reply.code(404).send({ error: 'channel_offline' });
    }

    const snapshotPath =
      `/ISAPI/Streaming/channels/${deviceStreamId}/picture` +
      `?videoResolutionWidth=${query.data.width}` +
      `&videoResolutionHeight=${query.data.height}`;

    const snapshot = await dependencies.client.getBinary(snapshotPath);
    if (!snapshot.contentType.toLowerCase().startsWith('image/')) {
      snapshot.stream.destroy();
      return reply.code(502).send({ error: 'snapshot_unavailable' });
    }

    reply
      .type('image/jpeg')
      .header('Cache-Control', 'private, max-age=2')
      .header('X-Content-Type-Options', 'nosniff');
    return reply.send(snapshot.stream);
  });
}
