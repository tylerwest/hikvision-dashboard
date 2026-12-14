import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PlaybackMedia } from '../jobs/playback-media.js';
import type { Thumbnails } from '../jobs/thumbnail-index.js';
import { PlaybackError, type PlaybackService } from '../lib/playback.js';

const startSchema = z.object({
  channel: z.coerce.number().int().min(1).max(64),
  start: z.string().min(1),
  end: z.string().min(1),
  segmentStart: z.string().min(1).optional(),
  playbackUri: z.string().url().optional(),
});

const stopSchema = z.object({
  stream: z.string().regex(/^pb_\d+_\d+$/),
});

const segmentsQuerySchema = z.object({
  channel: z.coerce.number().int().min(1).max(64),
  start: z.string().min(1),
  end: z.string().min(1),
});

export function registerPlaybackRoutes(
  app: FastifyInstance,
  playback: PlaybackService,
  media: PlaybackMedia,
  thumbnails?: Pick<Thumbnails, 'coverage'>,
): void {
  app.post('/api/playback', async (request, reply) => {
    const body = startSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    try {
      const session = await playback.start(body.data);
      return reply.send(session);
    } catch (error) {
      if (error instanceof PlaybackError) {
        const status = error.code === 'capacity_reached' ? 409 : 400;
        request.log.warn({ code: error.code }, 'playback source rejected');
        return reply.code(status).send({ error: error.code });
      }
      request.log.warn({ reason: 'unexpected playback failure' }, 'playback source failed');
      return reply.code(502).send({ error: 'playback_failed' });
    }
  });

  /**
   * Timeline overlay state: which segments have previews generated, which
   * are cached for instant playback, and where the background pass is now.
   * Polled while the playback page is open, so it is never cached.
   */
  app.get('/api/playback/segments', async (request, reply) => {
    const query = segmentsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const startMs = Date.parse(query.data.start);
    const endMs = Date.parse(query.data.end);
    if (
      Number.isNaN(startMs) ||
      Number.isNaN(endMs) ||
      endMs <= startMs ||
      endMs - startMs > 31 * 86_400_000
    ) {
      return reply.code(400).send({ error: 'invalid_range' });
    }
    if (!thumbnails) {
      return reply.send({ intervalSeconds: 10, active: null, segments: [] });
    }
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(await thumbnails.coverage(query.data.channel, startMs, endMs));
  });

  app.delete('/api/playback/:stream', async (request, reply) => {
    const params = stopSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    // Stopping the session alone leaves its ffmpeg holding the recorded
    // slot; stop the media session too and wait (bounded) for it to exit.
    await media.stopActive?.();
    await playback.stop(params.data.stream);
    return reply.code(204).send();
  });

  /**
   * Fragmented MP4 for MSE. This remuxes the recorded segment from the
   * preview cache when available, otherwise from the `ContentMgmt/download`,
   * for the session selected by `POST /api/playback`. The stream carries no
   * credentials and is bound to the authenticated session's lifetime.
   */
  app.get('/api/playback/:stream/media', async (request, reply) => {
    const params = stopSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const source = playback.requestFor(params.data.stream);
    if (!source) {
      return reply.code(404).send({ error: 'playback_not_found' });
    }

    try {
      const opened = await media.open(source);
      // Send headers now, before the first frame. A seek is served by
      // discarding packets from the segment head, so a position late in a
      // 39 min recording can take a while before the picture appears; the
      // browser/proxy must see an accepted stream waiting, not a request
      // that looks dead (which Fastify's send(stream) otherwise reports as a
      // 500 with no body).
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      reply.raw.flushHeaders();
      reply.raw.on('close', opened.stop);
      opened.stream.on('close', () => {
        reply.raw.removeListener('close', opened.stop);
        opened.stop();
      });
      opened.stream.pipe(reply.raw);
      return;
    } catch (error) {
      request.log.warn(
        { reason: error instanceof Error ? error.message : String(error) },
        'playback media failed',
      );
      return reply.code(502).send({ error: 'playback_unavailable' });
    }
  });
}
