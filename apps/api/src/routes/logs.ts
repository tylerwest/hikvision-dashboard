import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../auth/guard.js';
import type { HealthService } from '../lib/health.js';
import {
  LOG_EXPORT_MAX,
  LOG_MAJORS,
  LOG_PAGE_SIZE,
  majorLabel,
  minorLabel,
  wallClockFromIso,
  type DeviceLogService,
} from '../isapi/logs.js';

const WALL_CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;
const TOKEN = /^[A-Za-z0-9]+$/;

const querySchema = z.object({
  major: z.string().max(40).optional(),
  minor: z.string().max(60).optional(),
  start: z.string().regex(WALL_CLOCK).optional(),
  end: z.string().regex(WALL_CLOCK).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export interface DeviceLogRouteDependencies {
  logs: DeviceLogService;
  health: HealthService;
}

export function registerDeviceLogRoutes(
  app: FastifyInstance,
  deps: DeviceLogRouteDependencies,
): void {
  app.get('/api/system/logs', async (request, reply) => {
    if (!requireSession(request.session)) return reply.code(401).send({ error: 'unauthenticated' });
    const query = querySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request' });

    const filters = await resolveFilters(deps, query.data);
    if (!filters) return reply.code(400).send({ error: 'invalid_request' });

    const page = await deps.logs.search({
      major: filters.major,
      minor: filters.minor,
      start: filters.start,
      end: filters.end,
      offset: query.data.offset,
      limit: LOG_PAGE_SIZE,
    });

    reply.header('Cache-Control', 'private, no-store');
    return reply.send({ ...page, ...filters, majors: LOG_MAJORS });
  });

  app.get('/api/system/logs/export', async (request, reply) => {
    if (!requireSession(request.session)) return reply.code(401).send({ error: 'unauthenticated' });
    const query = querySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request' });

    const filters = await resolveFilters(deps, query.data);
    if (!filters) return reply.code(400).send({ error: 'invalid_request' });

    const { items, truncated } = await deps.logs.readAll(filters);
    const filename = `device-log-${filters.start.replace(/[-:T]/g, '')}-${filters.end.replace(/[-:T]/g, '')}.csv`;

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    if (truncated) reply.header('X-Log-Truncated', `true`);
    return reply.send(csv(items, truncated));
  });
}

interface ResolvedFilters {
  major: string | null;
  minor: string | null;
  start: string;
  end: string;
}

async function resolveFilters(
  deps: DeviceLogRouteDependencies,
  query: z.infer<typeof querySchema>,
): Promise<ResolvedFilters | null> {
  const major = query.major && TOKEN.test(query.major) ? query.major : null;
  if (query.major && !major) return null;
  const minor = major && query.minor && TOKEN.test(query.minor) ? query.minor : null;
  if (major && query.minor && !minor) return null;

  const end = query.end ?? (await deviceNow(deps)) ?? localWallClock();
  const start = query.start ?? shiftWallClock(end, -24 * 60 * 60_000);
  if (start > end) return null;
  return { major, minor, start, end };
}

/**
 * The log timestamps are device wall-clock labelled `Z`, so the default range
 * starts from the device clock rather than this server's.
 */
async function deviceNow(deps: DeviceLogRouteDependencies): Promise<string | null> {
  try {
    const health = await deps.health.get();
    return wallClockFromIso(health.clock?.deviceTime);
  } catch {
    return null;
  }
}

function localWallClock(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function shiftWallClock(value: string, deltaMs: number): string {
  const normalized = /Z$/.test(value) ? value : `${value}Z`;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) return value;
  return new Date(ms + deltaMs).toISOString().slice(0, 19);
}

function csv(
  items: Awaited<ReturnType<DeviceLogService['readAll']>>['items'],
  truncated: boolean,
): string {
  const lines = [
    ['Time', 'Major type', 'Minor type', 'Channel', 'User', 'IP address'].map(csvCell).join(','),
  ];
  for (const item of items) {
    lines.push(
      [
        csvCell(item.time.replace('T', ' ').replace(/Z$/, '')),
        csvCell(majorLabel(item.major)),
        csvCell(minorLabel(item.minor)),
        csvCell(item.channel === null ? '' : String(item.channel)),
        csvCell(item.userName ?? ''),
        csvCell(item.ipAddress ?? ''),
      ].join(','),
    );
  }
  if (truncated) lines.push(csvCell(`Truncated at ${LOG_EXPORT_MAX} entries`));
  // BOM so Excel opens the device's plain ASCII text as UTF-8.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function csvCell(value: string): string {
  // Prevent a device-supplied value from becoming a spreadsheet formula.
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}
