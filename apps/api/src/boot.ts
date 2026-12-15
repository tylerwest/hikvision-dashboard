import type { FastifyInstance } from 'fastify';
import { recordAppRestart } from './audit/lifecycle.js';
import type { AuditStore } from './audit/store.js';

export interface ConfiguredBootOptions {
  app: FastifyInstance;
  audit: AuditStore;
  live: { startPeriodic(): void };
  port: number;
}

/**
 * Bring up the configured runtime: listen first, then record the restart and
 * start live sync. Setup mode does not use this path, so `app.restart` is
 * written only after a configured-mode listen has succeeded.
 */
export async function startConfigured({
  app,
  audit,
  live,
  port,
}: ConfiguredBootOptions): Promise<void> {
  await app.listen({ host: '0.0.0.0', port });
  recordAppRestart(audit, app.log);
  live.startPeriodic();
}
