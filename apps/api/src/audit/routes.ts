import type { FastifyInstance } from 'fastify';
import type { AuditStore } from './store.js';
import { requireAdmin } from '../write/admin.js';

export function registerAuditRoutes(app: FastifyInstance, audit: AuditStore): void {
  app.get<{ Querystring: { limit?: string; offset?: string } }>(
    '/api/audit',
    async (request, reply) => {
      const session = requireAdmin(request, reply);
      if (!session) return reply;

      const limit = parseInteger(request.query.limit, 50, 1, 200);
      const offset = parseInteger(request.query.offset, 0, 0, 100_000);
      const result = await audit.list({ limit, offset });

      reply.header('Cache-Control', 'no-store');
      return reply.send({ ...result, limit, offset });
    },
  );
}

function parseInteger(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}
