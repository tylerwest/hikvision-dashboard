/** Shared shapes for the per-family editor registry. */

import type { XmlRecord } from '../../isapi/xml.js';

export type EditorKind = 'motion' | 'privacy' | 'line' | 'field' | 'osd';

export const EDITOR_KINDS: readonly EditorKind[] = ['motion', 'privacy', 'line', 'field', 'osd'];

export interface EditorScale {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface MotionEditorDocument {
  kind: 'motion';
  channel: number;
  hash: string;
  enabled: boolean;
  sensitivityLevel: number;
  rows: number;
  columns: number;
  gridMap: string;
}

export interface PrivacyRegion {
  id: number;
  points: Point[];
}

export interface PrivacyEditorDocument {
  kind: 'privacy';
  channel: number;
  hash: string;
  enabled: boolean;
  scale: EditorScale;
  regions: PrivacyRegion[];
}

export interface LineItemDocument {
  id: number;
  enabled: boolean;
  sensitivityLevel: number;
  direction: 'any' | 'left-right' | 'right-left';
  points: Point[];
}

export interface LineEditorDocument {
  kind: 'line';
  channel: number;
  hash: string;
  enabled: boolean;
  scale: EditorScale;
  items: LineItemDocument[];
}

export interface FieldRegion {
  id: number;
  sensitivityLevel: number;
  timeThreshold: number;
  objectOccupation: number;
  points: Point[];
}

export interface FieldEditorDocument {
  kind: 'field';
  channel: number;
  hash: string;
  enabled: boolean;
  scale: EditorScale;
  regions: FieldRegion[];
}

export interface TextOverlayDocument {
  id: number;
  enabled: boolean;
  positionX: number;
  positionY: number;
  text: string;
}

export interface OsdEditorDocument {
  kind: 'osd';
  channel: number;
  hash: string;
  scale: EditorScale;
  textOverlays: TextOverlayDocument[];
  dateTime: { enabled: boolean; x: number; y: number };
  channelName: { enabled: boolean; x: number; y: number };
}

export type EditorDocument =
  | MotionEditorDocument
  | PrivacyEditorDocument
  | LineEditorDocument
  | FieldEditorDocument
  | OsdEditorDocument;

/** Draft shapes the PUT routes accept after validation. */
export interface MotionDraft {
  enabled: boolean;
  sensitivityLevel: number;
  gridMap: string;
}

export interface PrivacyDraft {
  enabled: boolean;
  regions: PrivacyRegion[];
}

export interface LineDraft {
  enabled: boolean;
  items: LineItemDocument[];
}

export interface FieldDraft {
  enabled: boolean;
  regions: FieldRegion[];
}

export interface OsdDraft {
  textOverlays: TextOverlayDocument[];
  dateTime: { enabled: boolean; x: number; y: number };
  channelName: { enabled: boolean; x: number; y: number };
}

export type EditorDraft = MotionDraft | PrivacyDraft | LineDraft | FieldDraft | OsdDraft;

/** Handler contract every editor family implements. */
export interface EditorDescriptor<Document, Draft> {
  path: (channel: number) => string;
  read: (document: unknown, channel: number, hash: string) => Document;
  apply: (document: XmlRecord, draft: Draft) => unknown;
}
