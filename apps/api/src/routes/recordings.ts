import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { FrameExtractor } from '../jobs/ffmpeg.js';
import type { ThumbnailSegment, Thumbnails } from '../jobs/thumbnail-index.js';
import { PlaybackError, playbackSourceFor, redactRtsp } from '../lib/playback.js';
import type { RecordingsService } from '../isapi/recordings.js';

const daysQuerySchema = z.object({
  channel: z.coerce.number().int().min(1).max(64),
  year: z.coerce.number().int().min(1970).max(2100),
  month: z.coerce.number().int().min(1).max(12),
});

const searchQuerySchema = z.object({
  channel: z.coerce.number().int().min(1).max(64),
  start: z.string().min(1),
  end: z.string().min(1),
  cursor: z.coerce.number().int().min(0).optional(),
});

const snapshotQuerySchema = z.object({
  channel: z.coerce.number().int().min(1).max(64),
  at: z.string().min(1),
  end: z.string().min(1).optional(),
  /** Search result URI; contributes the track path to the RTSP snapshot. */
  playbackUri: z.string().url().optional(),
});

const thumbnailQuerySchema = z.object({
  channel: z.coerce.number().int().min(1).max(64),
  segmentStart: z.string().min(1),
  at: z.string().min(1),
});

export interface RecordingRouteDependencies {
  recordings: RecordingsService;
  config: AppConfig;
  frameExtractor: FrameExtractor;
  /** Cached timeline previews built from recorded segments. */
  thumbnails: Thumbnails;
  /**
   * True while the device is busy for background work: playback or another
   * snapshot holds the recorded slot, or an export is running. When busy,
   * leave thumbnail passes alone instead of cancelling them for this snapshot.
   */
  isRecordedSlotBusy?: () => boolean;
}

export function registerRecordingRoutes(
  app: FastifyInstance,
  dependencies: RecordingRouteDependencies,
): void {
  app.get('/api/recordings/days', async (request, reply) => {
    const query = daysQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    try {
      const result = await dependencies.recordings.days(
        query.data.channel,
        query.data.year,
        query.data.month,
      );
      reply.header('Cache-Control', 'private, max-age=30');
      return reply.send(result);
    } catch (error) {
      request.log.warn(
        { reason: error instanceof Error ? error.message : String(error) },
        'recording days failed',
      );
      return reply.code(502).send({ error: 'device_unavailable' });
    }
  });

  app.get('/api/recordings', async (request, reply) => {
    const query = searchQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const startMs = Date.parse(query.data.start);
    const endMs = Date.parse(query.data.end);
    if (
      Number.isNaN(startMs) ||
      Number.isNaN(endMs) ||
      endMs <= startMs ||
      endMs - startMs > 7 * 86_400_000
    ) {
      return reply.code(400).send({ error: 'invalid_range' });
    }

    try {
      const result = await dependencies.recordings.search(
        query.data.channel,
        query.data.start,
        query.data.end,
      );
      reply.header('Cache-Control', 'private, max-age=30');
      return reply.send({
        items: result.items,
        window: result.window,
        cursor: null,
      });
    } catch (error) {
      request.log.warn(
        { reason: error instanceof Error ? error.message : String(error) },
        'recording search failed',
      );
      return reply.code(502).send({ error: 'device_unavailable' });
    }
  });

  /**
   * Extract a still from a recording at an exact time over recorded RTSP.
   * The search `playbackUri`, when supplied, contributes only the track
   * path; the frame comes from the first frame at `at`. The source URL
   * carries credentials, so failures are logged redacted and only a short
   * code reaches the browser. A snapshot takes priority over a thumbnail
   * pass: unless the device is already busy for background work, the pass
   * is cancelled and the scheduler resumes it afterwards.
   */
  app.get('/api/recordings/snapshot', async (request, reply) => {
    const query = snapshotQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const atMs = Date.parse(query.data.at);
    const requestedEnd = query.data.end ? Date.parse(query.data.end) : Number.NaN;
    if (Number.isNaN(atMs)) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const endMs =
      Number.isNaN(requestedEnd) || requestedEnd <= atMs
        ? atMs + 5_000
        : Math.min(requestedEnd, atMs + 5_000);
    const at = new Date(atMs).toISOString();
    const end = new Date(endMs).toISOString();

    try {
      if (!dependencies.isRecordedSlotBusy?.()) {
        await dependencies.thumbnails.cancel();
      }
      const frame = await dependencies.frameExtractor.extract({
        source: playbackSourceFor(dependencies.config, {
          channel: query.data.channel,
          start: at,
          end,
          ...(query.data.playbackUri ? { playbackUri: query.data.playbackUri } : {}),
        }),
      });
      if (frame.length < 2 || frame[0] !== 0xff || frame[1] !== 0xd8) {
        return reply.code(502).send({ error: 'snapshot_unavailable' });
      }
      reply
        .type('image/jpeg')
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff');
      return reply.send(frame);
    } catch (error) {
      if (error instanceof PlaybackError) {
        return reply.code(400).send({ error: error.code });
      }
      request.log.warn(
        { reason: redactRtsp(error instanceof Error ? error.message : String(error)) },
        'recording snapshot failed',
      );
      return reply.code(502).send({ error: 'snapshot_unavailable' });
    }
  });

  /**
   * The indexed frame at or before `at`, with its own source time. A miss
   * returns 404 rather than a frame from a different moment.
   */
  app.get('/api/recordings/thumbnail', async (request, reply) => {
    const query = thumbnailQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const atMs = Date.parse(query.data.at);
    const segmentStartMs = Date.parse(query.data.segmentStart);
    if (
      Number.isNaN(atMs) ||
      Number.isNaN(segmentStartMs) ||
      atMs < segmentStartMs - 86_400_000 ||
      atMs > segmentStartMs + 7 * 86_400_000
    ) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const segment: ThumbnailSegment = {
      channel: query.data.channel,
      segmentStart: new Date(segmentStartMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      segmentEnd: new Date(atMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };
    const hit = await dependencies.thumbnails.nearest(segment, atMs);
    if (!hit) {
      return reply.code(404).send({ error: 'thumbnail_unavailable' });
    }
    reply
      .type('image/jpeg')
      .header('Cache-Control', 'private, max-age=60')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Thumbnail-Time', hit.at);
    return reply.send(hit.jpeg);
  });
}
