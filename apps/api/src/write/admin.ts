import type { FastifyReply, FastifyRequest } from 'fastify';
import { requireSession } from '../auth/guard.js';
import type { DashboardSession } from '../auth/session-store.js';

/**
 * Guard for write routes and the audit log. Every route is already behind the
 * session guard; this keeps the handler's intent explicit and returns the
 * session for audit records.
 */
export function requireAdmin(
  request: FastifyRequest,
  _reply: FastifyReply,
): DashboardSession | undefined {
  return requireSession(request.session);
}

export function bodyRecord(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}
