import type { FastifyInstance } from 'fastify';
import type { AuditStore } from '../audit/store.js';
import {
  applyEditorDraft,
  EDITOR_KINDS,
  editorFingerprint,
  editorPath,
  readEditor,
  type EditorDraft,
  type EditorKind,
  type FieldDraft,
  type LineDraft,
  type MotionDraft,
  type OsdDraft,
  type PrivacyDraft,
} from '../lib/editors.js';
import { bodyRecord, requireAdmin } from '../write/admin.js';
import { auditedWrite } from '../write/audited-write.js';
import type { WriteClient } from '../write/update-isapi.js';
import {
  ValidationError,
  validatePoints,
  validateScale,
  validateSensitivity,
  validateGridMap,
  validateOverlayText,
} from '../write/validate.js';

export interface EditorWriteDeps {
  client: WriteClient;
  audit: AuditStore;
}

export function registerEditorWriteRoutes(app: FastifyInstance, deps: EditorWriteDeps): void {
  app.get<{ Params: { channel: string; kind: string } }>(
    '/api/editors/:channel/:kind',
    async (request, reply) => {
      const session = requireAdmin(request, reply);
      if (!session) return reply;

      const channel = parseChannel(request.params.channel);
      const kind = parseKind(request.params.kind);
      const document = await deps.client.get<unknown>(editorPath(kind, channel));
      reply.header('Cache-Control', 'no-store');
      return reply.send(readEditor(kind, document, channel));
    },
  );

  app.put<{ Params: { channel: string; kind: string } }>(
    '/api/editors/:channel/:kind',
    async (request, reply) => {
      const session = requireAdmin(request, reply);
      if (!session) return reply;

      const channel = parseChannel(request.params.channel);
      const kind = parseKind(request.params.kind);
      const path = editorPath(kind, channel);
      const body = bodyRecord(request.body);
      const expectedHash = typeof body.expectedHash === 'string' ? body.expectedHash : undefined;

      // Read first so drafts are validated against the device's real scale,
      // grid dimensions, and existing ids rather than client-supplied bounds.
      const current = await deps.client.get<unknown>(path);
      const currentDoc = readEditor(kind, current, channel);
      const draft = parseDraft(kind, body, currentDoc);

      const result = await auditedWrite({
        client: deps.client,
        audit: deps.audit,
        userName: session.userName,
        action: `editor.${kind}.write`,
        target: path,
        path,
        ...(expectedHash ? { expectedHash } : {}),
        mutate: (document) => applyEditorDraft(kind, document, draft),
        verify: (after, expected) =>
          editorFingerprint(kind, after, channel) === editorFingerprint(kind, expected, channel),
      });

      return reply.send(readEditor(kind, result.after, channel));
    },
  );
}

function parseDraft(
  kind: EditorKind,
  body: Record<string, unknown>,
  current: ReturnType<typeof readEditor>,
): EditorDraft {
  switch (kind) {
    case 'motion':
      return parseMotionDraft(body, current as Extract<typeof current, { kind: 'motion' }>);
    case 'privacy':
      return parsePrivacyDraft(body, current as Extract<typeof current, { kind: 'privacy' }>);
    case 'line':
      return parseLineDraft(body, current as Extract<typeof current, { kind: 'line' }>);
    case 'field':
      return parseFieldDraft(body, current as Extract<typeof current, { kind: 'field' }>);
    case 'osd':
      return parseOsdDraft(body, current as Extract<typeof current, { kind: 'osd' }>);
  }
}

function parseMotionDraft(
  body: Record<string, unknown>,
  current: { rows: number; columns: number },
): MotionDraft {
  return {
    enabled: requireBoolean(body.enabled, 'Enabled'),
    sensitivityLevel: validateSensitivity(body.sensitivityLevel, 0, 6),
    gridMap: validateGridMap(body.gridMap, current.rows, current.columns),
  };
}

function parsePrivacyDraft(
  body: Record<string, unknown>,
  current: { scale: { width: number; height: number } },
): PrivacyDraft {
  const scale = validateScale(current.scale);
  const regions = requireArray(body.regions, 'Privacy regions').map((entry, index) => {
    const record = requireRecord(entry, `Privacy region ${index + 1}`);
    return {
      id: optionalId(record.id, index + 1),
      points: validatePoints(record.points, {
        min: 3,
        max: 10,
        scaleWidth: scale.width,
        scaleHeight: scale.height,
        label: `Privacy region ${index + 1}`,
      }),
    };
  });
  if (regions.length > 8) throw new ValidationError('At most 8 privacy regions are supported.');
  return { enabled: requireBoolean(body.enabled, 'Enabled'), regions };
}

function parseLineDraft(
  body: Record<string, unknown>,
  current: { scale: { width: number; height: number } },
): LineDraft {
  const scale = validateScale(current.scale);
  const items: LineDraft['items'] = requireArray(body.items, 'Line items').map((entry, index) => {
    const record = requireRecord(entry, `Line item ${index + 1}`);
    return {
      id: optionalId(record.id, index + 1),
      enabled: requireBoolean(record.enabled, 'Line enabled'),
      sensitivityLevel: validateSensitivity(record.sensitivityLevel, 1, 100),
      direction: parseDirection(record.direction),
      points: validatePoints(record.points, {
        min: 2,
        max: 2,
        scaleWidth: scale.width,
        scaleHeight: scale.height,
        label: `Line item ${index + 1}`,
      }),
    };
  });
  if (items.length < 1 || items.length > 4) {
    throw new ValidationError('Between 1 and 4 line items are supported.');
  }
  return { enabled: requireBoolean(body.enabled, 'Enabled'), items };
}

function parseFieldDraft(
  body: Record<string, unknown>,
  current: { scale: { width: number; height: number } },
): FieldDraft {
  const scale = validateScale(current.scale);
  const regions: FieldDraft['regions'] = requireArray(body.regions, 'Field regions').map(
    (entry, index) => {
      const record = requireRecord(entry, `Field region ${index + 1}`);
      return {
        id: optionalId(record.id, index + 1),
        sensitivityLevel: validateSensitivity(record.sensitivityLevel, 1, 100),
        timeThreshold: validateSensitivity(record.timeThreshold, 0, 10),
        objectOccupation: validateSensitivity(record.objectOccupation, 1, 100),
        points: validatePoints(record.points, {
          min: 3,
          max: 10,
          scaleWidth: scale.width,
          scaleHeight: scale.height,
          label: `Field region ${index + 1}`,
        }),
      };
    },
  );
  if (regions.length < 1 || regions.length > 4) {
    throw new ValidationError('Between 1 and 4 field regions are supported.');
  }
  return { enabled: requireBoolean(body.enabled, 'Enabled'), regions };
}

function parseOsdDraft(
  body: Record<string, unknown>,
  current: { scale: { width: number; height: number } },
): OsdDraft {
  const scale = validateScale(current.scale);
  const textOverlays: OsdDraft['textOverlays'] = requireArray(
    body.textOverlays,
    'Text overlays',
  ).map((entry, index) => {
    const record = requireRecord(entry, `Text overlay ${index + 1}`);
    const id = optionalId(record.id, index + 1);
    if (id < 1 || id > 8) throw new ValidationError('Text overlay ids must be between 1 and 8.');
    return {
      id,
      enabled: requireBoolean(record.enabled, 'Text overlay enabled'),
      positionX: boundedNumber(record.positionX, 'Text overlay x', scale.width),
      positionY: boundedNumber(record.positionY, 'Text overlay y', scale.height),
      text: validateOverlayText(record.text),
    };
  });
  const dateTimeRecord = requireRecord(body.dateTime, 'Date and time overlay');
  const channelNameRecord = requireRecord(body.channelName, 'Channel name overlay');
  return {
    textOverlays,
    dateTime: {
      enabled: requireBoolean(dateTimeRecord.enabled, 'Date and time enabled'),
      x: boundedNumber(dateTimeRecord.x, 'Date and time x', scale.width),
      y: boundedNumber(dateTimeRecord.y, 'Date and time y', scale.height),
    },
    channelName: {
      enabled: requireBoolean(channelNameRecord.enabled, 'Channel name enabled'),
      x: boundedNumber(channelNameRecord.x, 'Channel name x', scale.width),
      y: boundedNumber(channelNameRecord.y, 'Channel name y', scale.height),
    },
  };
}

function parseChannel(value: string): number {
  const channel = Number(value);
  if (!Number.isInteger(channel) || channel < 1 || channel > 64) {
    throw new ValidationError('Channel id is not valid.');
  }
  return channel;
}

function parseKind(value: string): EditorKind {
  if ((EDITOR_KINDS as readonly string[]).includes(value)) return value as EditorKind;
  throw new ValidationError('Unknown editor.');
}

function parseDirection(value: unknown): 'any' | 'left-right' | 'right-left' {
  if (value === 'any' || value === 'left-right' || value === 'right-left') return value;
  throw new ValidationError('Direction must be any, left-right, or right-left.');
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new ValidationError(`${label} must be true or false.`);
  return value;
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError(`${label} must be a list.`);
  return value;
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(`${label} is invalid.`);
  }
  return value as Record<string, unknown>;
}

function optionalId(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 32) {
    throw new ValidationError('Region id is not valid.');
  }
  return value;
}

function boundedNumber(value: unknown, label: string, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw new ValidationError(`${label} must be between 0 and ${max}.`);
  }
  return value;
}
