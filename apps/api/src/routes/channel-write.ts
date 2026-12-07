import type { FastifyInstance } from 'fastify';
import type { AuditStore } from '../audit/store.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { asRecord, child, numberValue, textValue } from '../isapi/xml.js';
import type { ChannelService } from '../lib/channels.js';
import { bodyRecord, requireAdmin } from '../write/admin.js';
import { auditedWrite } from '../write/audited-write.js';
import type { WriteClient } from '../write/update-isapi.js';
import {
  ValidationError,
  validateChannelName,
  validateStreamParams,
  type StreamParamsInput,
} from '../write/validate.js';

export interface ChannelWriteDeps {
  client: WriteClient;
  audit: AuditStore;
  channels: ChannelService;
}

type StreamKind = 'main' | 'sub';

export function registerChannelWriteRoutes(app: FastifyInstance, deps: ChannelWriteDeps): void {
  app.put<{ Params: { id: string } }>('/api/channels/:id', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    const id = parseChannelId(request.params.id);
    const body = bodyRecord(request.body);
    const name = validateChannelName(body.name);
    const expectedHash = optionalString(body.expectedHash);
    const path = `${ENDPOINTS.channels}/${id}`;

    const result = await auditedWrite({
      client: deps.client,
      audit: deps.audit,
      userName: session.userName,
      action: 'channel.name.write',
      target: path,
      path,
      ...(expectedHash ? { expectedHash } : {}),
      mutate: (document) => {
        const root = asRecord(asRecord(document).InputProxyChannel);
        root.name = name;
        return document;
      },
      verify: (after) => {
        const root = asRecord(asRecord(after).InputProxyChannel);
        return textValue(child(root, 'name')) === name;
      },
    });

    deps.channels.invalidate();
    const root = asRecord(asRecord(result.after).InputProxyChannel);
    return reply.send({
      ok: true,
      channel: { id, name: textValue(child(root, 'name')) ?? name },
      hash: result.afterHash,
    });
  });

  app.put<{ Params: { id: string; kind: string } }>(
    '/api/channels/:id/streams/:kind',
    async (request, reply) => {
      const session = requireAdmin(request, reply);
      if (!session) return reply;

      const id = parseChannelId(request.params.id);
      const kind = parseStreamKind(request.params.kind);
      const params = validateStreamParams(request.body);
      const body = bodyRecord(request.body);
      const expectedHash = optionalString(body.expectedHash);

      const channel = await deps.channels.get(id);
      if (!channel) {
        return reply.code(404).send({ error: 'not_found', message: 'Channel not found.' });
      }

      const streamId = kind === 'main' ? channel.streamIds[0] : channel.streamIds[1];
      if (streamId === undefined) {
        return reply.code(409).send({
          error: 'stream_unavailable',
          message: `The ${kind} stream is not available for this channel.`,
        });
      }

      const path = `/ISAPI/Streaming/channels/${streamId}`;
      const result = await auditedWrite({
        client: deps.client,
        audit: deps.audit,
        userName: session.userName,
        action: 'channel.stream.write',
        target: path,
        path,
        ...(expectedHash ? { expectedHash } : {}),
        mutate: (document) => {
          const root = asRecord(asRecord(document).StreamingChannel);
          const video = asRecord(child(root, 'Video'));
          if (!video || Object.keys(video).length === 0) {
            throw new ValidationError(
              'The device did not return an encoding profile for this stream.',
            );
          }
          video.videoResolutionWidth = String(params.width);
          video.videoResolutionHeight = String(params.height);
          video.vbrUpperCap = String(params.bitrateKbps);
          video.maxFrameRate = String(params.frameRate);
          return document;
        },
        verify: (after) => {
          const video = asRecord(child(asRecord(asRecord(after).StreamingChannel), 'Video'));
          return streamMatches(video, params);
        },
      });

      deps.channels.invalidate();
      const video = asRecord(child(asRecord(asRecord(result.after).StreamingChannel), 'Video'));
      return reply.send({
        ok: true,
        stream: kind,
        params: {
          width: numberValue(child(video, 'videoResolutionWidth')) ?? params.width,
          height: numberValue(child(video, 'videoResolutionHeight')) ?? params.height,
          bitrateKbps: numberValue(child(video, 'vbrUpperCap')) ?? params.bitrateKbps,
          frameRate: numberValue(child(video, 'maxFrameRate')) ?? params.frameRate,
        },
        hash: result.afterHash,
      });
    },
  );
}

function streamMatches(video: Record<string, unknown>, params: StreamParamsInput): boolean {
  return (
    numberValue(child(video, 'videoResolutionWidth')) === params.width &&
    numberValue(child(video, 'videoResolutionHeight')) === params.height &&
    numberValue(child(video, 'vbrUpperCap')) === params.bitrateKbps &&
    numberValue(child(video, 'maxFrameRate')) === params.frameRate
  );
}

function parseChannelId(value: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1 || id > 64) {
    throw new ValidationError('Channel id is not valid.');
  }
  return id;
}

function parseStreamKind(value: string): StreamKind {
  if (value === 'main' || value === 'sub') return value;
  throw new ValidationError('Stream must be main or sub.');
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
