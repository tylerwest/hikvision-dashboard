import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AuditStore } from '../audit/store.js';
import { requireSession } from '../auth/guard.js';
import type { ChannelService } from '../lib/channels.js';
import { hashDocument, type WriteClient } from '../write/update-isapi.js';
import {
  applyRecordingPlan,
  planMatches,
  readRecordingPlan,
  validateRecordingPlanDraft,
} from '../lib/recording-plan.js';
import { bodyRecord, requireAdmin } from '../write/admin.js';
import { auditedWrite } from '../write/audited-write.js';
import { ValidationError } from '../write/validate.js';

export interface RecordingPlanDeps {
  client: WriteClient;
  audit: AuditStore;
  channels: ChannelService;
}

export function registerRecordingPlanRoutes(app: FastifyInstance, deps: RecordingPlanDeps): void {
  app.get<{ Params: { id: string } }>('/api/recordings/tracks/:id/plan', async (request, reply) => {
    requireSession(request.session);
    const trackId = parseTrackId(request.params.id);
    return sendPlan(deps, trackId, reply);
  });

  app.put<{ Params: { id: string } }>('/api/recordings/tracks/:id/plan', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    const trackId = parseTrackId(request.params.id);
    return writePlan(deps, trackId, session.userName, request.body, reply);
  });

  // Channel-scoped aliases so the browser never needs the device's internal
  // streaming proxy ids. The track id is the channel's first stream id.
  app.get<{ Params: { id: string } }>('/api/channels/:id/plan', async (request, reply) => {
    requireSession(request.session);
    const resolved = await resolveChannelTrack(deps, parseChannelId(request.params.id), reply);
    if (!resolved) return reply;
    return sendPlan(deps, resolved, reply);
  });

  app.put<{ Params: { id: string } }>('/api/channels/:id/plan', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    const resolved = await resolveChannelTrack(deps, parseChannelId(request.params.id), reply);
    if (!resolved) return reply;
    return writePlan(deps, resolved, session.userName, request.body, reply);
  });
}

async function sendPlan(deps: RecordingPlanDeps, trackId: string, reply: FastifyReply) {
  const path = `/ISAPI/ContentMgmt/record/tracks/${trackId}`;
  const document = await deps.client.get<unknown>(path);
  reply.header('Cache-Control', 'no-store');
  return reply.send(readRecordingPlan(document, trackId, hashDocument(document)));
}

async function writePlan(
  deps: RecordingPlanDeps,
  trackId: string,
  userName: string,
  body: unknown,
  reply: FastifyReply,
) {
  const record = bodyRecord(body);
  const days = validateRecordingPlanDraft(record.days);
  const expectedHash = typeof record.expectedHash === 'string' ? record.expectedHash : undefined;
  const path = `/ISAPI/ContentMgmt/record/tracks/${trackId}`;

  const result = await auditedWrite({
    client: deps.client,
    audit: deps.audit,
    userName,
    action: 'recording.plan.write',
    target: path,
    path,
    ...(expectedHash ? { expectedHash } : {}),
    mutate: (document) => applyRecordingPlan(document, days),
    verify: (after) => planMatches(after, days),
  });

  return reply.send({
    ok: true,
    plan: readRecordingPlan(result.after, trackId, result.afterHash),
  });
}

async function resolveChannelTrack(
  deps: RecordingPlanDeps,
  channelId: number,
  reply: FastifyReply,
): Promise<string | undefined> {
  const channel = await deps.channels.get(channelId);
  if (!channel) {
    void reply.code(404).send({ error: 'not_found', message: 'Channel not found.' });
    return undefined;
  }
  const trackId = channel.streamIds[0];
  if (trackId === undefined) {
    void reply.code(409).send({
      error: 'track_unavailable',
      message: 'The device did not report a recording track for this channel.',
    });
    return undefined;
  }
  return String(trackId);
}

function parseTrackId(value: string): string {
  if (!/^[1-9]\d{2,3}$/.test(value)) throw new ValidationError('Track id is not valid.');
  return value;
}

function parseChannelId(value: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1 || id > 64) {
    throw new ValidationError('Channel id is not valid.');
  }
  return id;
}
