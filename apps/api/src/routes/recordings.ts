import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { FrameExtractor } from '../jobs/ffmpeg.js';
import type { PlaybackSnapshot } from '../jobs/playback-snapshot.js';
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
  /** Search result URI; enables the IMKH download fallback. */
  playbackUri: z.string().url().optional(),
});

const thumbnailsQuerySchema = z.object({
  channel: z.coerce.number().int().min(1).max(64),
  segmentStart: z.string().min(1),
  segmentEnd: z.string().min(1),
  playbackUri: z.string().url().optional(),
  /** Hovered time; the pass generates the nearest frame first. */
  at: z.string().min(1).optional(),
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
  /** IMKH download fallback for firmware whose playback RTSP rejects Digest. */
  snapshot: PlaybackSnapshot;
  /** Cached timeline previews built from recorded segments. */
  thumbnails: Thumbnails;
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
   * Extract a still from a recording at an exact time. When the client supplies
   * the search result's `playbackUri`, the frame comes from the IMKH download
   * path, which is the only media path that works on firmware rejecting recorded
   * playback RTSP. Without a URI it falls back to direct RTSP extraction. The
   * source URL carries credentials, so failures are logged redacted and only a
   * short code reaches the browser.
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
      const frame = query.data.playbackUri
        ? await dependencies.snapshot.capture({
            channel: query.data.channel,
            start: at,
            end,
            playbackUri: query.data.playbackUri,
          })
        : await dependencies.frameExtractor.extract({
            source: playbackSourceFor(dependencies.config, {
              channel: query.data.channel,
              start: at,
              end,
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
   * Preview index progress for one recorded segment. The first request starts a
   * pass; later requests report it. The pass reads the device (never writes) and
   * is serialized with playback so it cannot starve the player.
   */
  app.get('/api/recordings/thumbnails', async (request, reply) => {
    const query = thumbnailsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const segment = segmentFromQuery(
      query.data.channel,
      query.data.segmentStart,
      query.data.segmentEnd,
      query.data.playbackUri,
    );
    if (!segment) {
      return reply.code(400).send({ error: 'invalid_range' });
    }

    const atMs = query.data.at ? Date.parse(query.data.at) : Number.NaN;

    try {
      const progress = await dependencies.thumbnails.ensure(
        segment,
        Number.isNaN(atMs) ? undefined : atMs,
      );
      reply.header('Cache-Control', 'private, no-store');
      return reply.send(progress);
    } catch (error) {
      request.log.warn(
        { reason: redactRtsp(error instanceof Error ? error.message : String(error)) },
        'thumbnail index failed',
      );
      return reply.code(502).send({ error: 'thumbnail_unavailable' });
    }
  });

  /**
   * Developer view of the render queue: the segment holding the single device
   * slot, the frames it has written, and the newest request waiting behind it.
   */
  app.get('/api/recordings/thumbnails/queue', async (_request, reply) => {
    const snapshot = await dependencies.thumbnails.queue();
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(snapshot);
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

/** Validate a segment's bounds and turn it into the indexer's shape. */
function segmentFromQuery(
  channel: number,
  segmentStart: string,
  segmentEnd: string,
  playbackUri?: string,
): ThumbnailSegment | null {
  const startMs = Date.parse(segmentStart);
  const endMs = Date.parse(segmentEnd);
  if (
    Number.isNaN(startMs) ||
    Number.isNaN(endMs) ||
    endMs <= startMs ||
    endMs - startMs > 7 * 86_400_000
  ) {
    return null;
  }
  return {
    channel,
    segmentStart: new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    segmentEnd: new Date(endMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    ...(playbackUri ? { playbackUri } : {}),
  };
}
