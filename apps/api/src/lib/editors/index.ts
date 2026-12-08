import { fieldEditor } from './field.js';
import { lineEditor } from './line.js';
import { motionEditor } from './motion.js';
import { osdEditor } from './osd.js';
import { privacyEditor } from './privacy.js';
import type { XmlRecord } from '../../isapi/xml.js';
import { cloneRecord } from './shared.js';
import type { EditorDescriptor, EditorDocument, EditorDraft, EditorKind } from './types.js';

const REGISTRY: Record<EditorKind, EditorDescriptor<unknown, unknown>> = {
  motion: motionEditor as EditorDescriptor<unknown, unknown>,
  privacy: privacyEditor as EditorDescriptor<unknown, unknown>,
  line: lineEditor as EditorDescriptor<unknown, unknown>,
  field: fieldEditor as EditorDescriptor<unknown, unknown>,
  osd: osdEditor as EditorDescriptor<unknown, unknown>,
};

export function editorPath(kind: EditorKind, channel: number): string {
  return REGISTRY[kind].path(channel);
}

export function readEditor(kind: EditorKind, document: unknown, channel: number): EditorDocument {
  return REGISTRY[kind].read(document, channel, '') as EditorDocument;
}

/** Stable projection of an editor document with the hash removed. */
export function editorFingerprint(kind: EditorKind, document: unknown, channel: number): string {
  const { hash: _hash, ...rest } = readEditor(kind, document, channel);
  const canonical = rest as Record<string, unknown>;
  for (const key of ['regions', 'items', 'textOverlays']) {
    const value = canonical[key];
    if (Array.isArray(value)) {
      canonical[key] = [...value].sort(
        (left: { id?: number }, right: { id?: number }) => (left.id ?? 0) - (right.id ?? 0),
      );
    }
  }
  if (canonical.channelName && typeof canonical.channelName === 'object') {
    const { enabled, x, y } = canonical.channelName as { enabled: boolean; x: number; y: number };
    canonical.channelName = { enabled, x, y };
  }
  return JSON.stringify(sortKeys(canonical));
}

export function applyEditorDraft(kind: EditorKind, document: unknown, draft: EditorDraft): unknown {
  return REGISTRY[kind].apply(cloneRecord(document) as XmlRecord, draft);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) sorted[key] = sortKeys(source[key]);
  return sorted;
}

export * from './types.js';
export { EditorScaleError } from './shared.js';
