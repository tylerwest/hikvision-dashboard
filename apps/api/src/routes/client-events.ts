import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../auth/guard.js';
import type { ClientEventsStore } from '../lib/client-events.js';
import { redactSecrets } from '../lib/logger.js';

const eventSchema = z.object({
  type: z.enum([
    'player.transport',
    'player.stall',
    'player.error',
    'web.error',
    'web.unhandledrejection',
    'network',
    'visibility',
    'page.view',
    'page.leave',
    'heartbeat',
    'playback.select',
    'playback.seek',
    'playback.download',
    'playback.stop',
    'playback.snapshot',
    'ui.click',
  ]),
  transport: z.enum(['webrtc', 'mse']).optional(),
  message: z.string().max(300).optional(),
  durationMs: z.number().nonnegative().max(600_000).optional(),
  at: z.number().finite().optional(),
  data: z
    .record(z.string().max(40), z.union([z.string().max(100), z.number(), z.boolean()]))
    .refine((value) => Object.keys(value).length <= 10, {
      message: 'data must have at most 10 keys',
    })
    .optional(),
});

const bodySchema = z.object({ events: z.array(eventSchema).min(1).max(20) });

const RATE_LIMIT = 120;
const RATE_WINDOW_MS = 60_000;

/** Browser address as seen by the web proxy; only used for troubleshooting labels. */
function viewerAddress(request: FastifyRequest): string {
  const forwarded = request.headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  return (first || request.ip).slice(0, 64);
}

/**
 * Browser-reported events the server cannot observe itself (WebRTC/ICE
 * outcomes, stall-watchdog fires, page errors, page views, playback clicks).
 * Session + CSRF required like every other mutation; payloads are schema-bounded, URL/credential-scrubbed,
 * rate-limited, logged through Pino, and kept in a bounded ring for the
 * diagnostics bundle. Page-view, page-leave, heartbeat, playback-click, and
 * ui.click events are debug-level diagnostics, so the click path shows under
 * LOG_LEVEL=debug only. This endpoint changes no device or app state.
 */
export function registerClientEventRoutes(
  app: FastifyInstance,
  deps: { store: ClientEventsStore },
): void {
  const stamps: number[] = [];

  app.post('/api/client-events', async (request, reply) => {
    const session = requireSession(request.session);
    const actorLabel = `${session.userName} from ${viewerAddress(request)}`;
    const now = Date.now();
    while (stamps.length > 0 && now - (stamps[0] as number) > RATE_WINDOW_MS) stamps.shift();
    if (stamps.length >= RATE_LIMIT) {
      return reply.code(429).send({ error: 'rate_limited' });
    }
    // Count the attempt before parsing: invalid payloads spend the same
    // rate budget as valid ones, so probing the schema is not free.
    stamps.push(now);

    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    let accepted = 0;
    for (const event of parsed.data.events) {
      const scrubbed = {
        ...event,
        ...(event.message ? { message: redactSecrets(event.message) } : {}),
        ...(event.data
          ? {
              data: Object.fromEntries(
                Object.entries(event.data).map(([key, value]) => [
                  key,
                  typeof value === 'string' ? redactSecrets(value) : value,
                ]),
              ),
            }
          : {}),
      };
      deps.store.add(scrubbed, { key: session.sid, label: actorLabel });
      accepted += 1;
      const fields = {
        clientEventType: scrubbed.type,
        transport: scrubbed.transport,
        message: scrubbed.message,
        durationMs: scrubbed.durationMs,
        data: scrubbed.data,
      };
      if (
        scrubbed.type === 'player.stall' ||
        scrubbed.type === 'player.error' ||
        scrubbed.type === 'web.error' ||
        scrubbed.type === 'web.unhandledrejection'
      ) {
        request.log.warn(fields, 'client event');
      } else if (
        scrubbed.type === 'page.view' ||
        scrubbed.type === 'page.leave' ||
        scrubbed.type === 'heartbeat' ||
        scrubbed.type === 'ui.click' ||
        scrubbed.type.startsWith('playback.')
      ) {
        // Click-path diagnostics only: visible when LOG_LEVEL=debug.
        request.log.debug(fields, 'client event');
      } else {
        request.log.info(fields, 'client event');
      }
    }
    return reply.code(202).send({ accepted });
  });
}
