import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../auth/guard.js';
import {
  EVENT_POLICY,
  eventReferenceMs,
  eventWindow,
  mergeEvents,
  type RecentEvent,
} from '../lib/events.js';
import type { HealthService } from '../lib/health.js';
import type { RecordingsService } from '../isapi/recordings.js';

const querySchema = z.object({
  minutes: z.coerce.number().int().min(1).max(EVENT_POLICY.maxWindowMinutes).optional(),
  channels: z.string().optional(),
});

export interface EventRouteDependencies {
  recordings: RecordingsService;
  health: HealthService;
  now?: () => number;
}

/**
 * Recent events are derived from a recording search over a short window. This
 * firmware has no usable alert stream, so the Events page polls and shows a
 * documented delay rather than claiming live push.
 */
export function registerEventRoutes(app: FastifyInstance, deps: EventRouteDependencies): void {
  app.get('/api/events', async (request, reply) => {
    if (!requireSession(request.session)) return reply.code(401).send({ error: 'unauthenticated' });
    const query = querySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request' });

    const requested = parseChannels(query.data.channels);
    const health = await deps.health.get();
    const channels =
      requested ?? health.channels.filter((channel) => channel.online).map((channel) => channel.id);
    const reference = eventReferenceMs((deps.now ?? Date.now)(), health.clock);
    if (channels.length === 0) {
      return reply.send(emptyResponse(deps, reference.clockSource));
    }

    const window = eventWindow(reference.nowMs, query.data.minutes);
    const results = await Promise.allSettled(
      channels
        .slice(0, 16)
        .map((channel) => deps.recordings.search(channel, window.start, window.end)),
    );

    const fulfilled = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value.items] : [],
    );
    const failed = channels
      .slice(0, 16)
      .filter((_, index) => results[index]?.status === 'rejected');
    const items: RecentEvent[] = mergeEvents(fulfilled).slice(0, EVENT_POLICY.maxItems);

    reply.header('Cache-Control', 'private, no-store');
    return reply.send({
      ...emptyResponse(deps, reference.clockSource),
      window,
      items,
      failedChannels: failed,
    });
  });
}

function emptyResponse(deps: EventRouteDependencies, clockSource: 'device' | 'server') {
  return {
    polledAt: new Date((deps.now ?? Date.now)()).toISOString(),
    pollIntervalSeconds: EVENT_POLICY.pollIntervalSeconds,
    latencySeconds: EVENT_POLICY.pollIntervalSeconds,
    realtime: false,
    clockSource,
    window: null as { start: string; end: string; minutes: number } | null,
    items: [] as RecentEvent[],
    failedChannels: [] as number[],
  };
}

function parseChannels(value: string | undefined): number[] | null {
  if (!value) return null;
  const channels = value
    .split(',')
    .map((entry) => Number(entry.trim()))
    .filter((entry) => Number.isInteger(entry) && entry >= 1 && entry <= 64);
  return channels.length > 0 ? [...new Set(channels)] : null;
}
