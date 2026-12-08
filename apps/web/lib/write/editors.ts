import { apiFetch } from '../api';

export interface EditorScale {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export type EditorKind = 'motion' | 'privacy' | 'line' | 'field' | 'osd';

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

export type LineDirection = 'any' | 'left-right' | 'right-left';

export interface LineItem {
  id: number;
  enabled: boolean;
  sensitivityLevel: number;
  direction: LineDirection;
  points: Point[];
}

export interface LineEditorDocument {
  kind: 'line';
  channel: number;
  hash: string;
  enabled: boolean;
  scale: EditorScale;
  items: LineItem[];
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

export interface TextOverlay {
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
  textOverlays: TextOverlay[];
  dateTime: { enabled: boolean; x: number; y: number };
  channelName: { enabled: boolean; x: number; y: number };
}

export type EditorDocument =
  | MotionEditorDocument
  | PrivacyEditorDocument
  | LineEditorDocument
  | FieldEditorDocument
  | OsdEditorDocument;

/** Lets `useEditorDocument(channel, 'motion')` resolve to the exact document. */
export interface EditorDocumentMap {
  motion: MotionEditorDocument;
  privacy: PrivacyEditorDocument;
  line: LineEditorDocument;
  field: FieldEditorDocument;
  osd: OsdEditorDocument;
}

export async function getEditorDocument<K extends EditorKind>(
  channel: number,
  kind: K,
): Promise<EditorDocumentMap[K]> {
  return apiFetch<EditorDocumentMap[K]>(`/api/editors/${channel}/${kind}`);
}

export async function saveEditorDocument(
  channel: number,
  kind: EditorKind,
  draft: Record<string, unknown>,
  csrfToken: string,
): Promise<EditorDocument> {
  return apiFetch<EditorDocument>(`/api/editors/${channel}/${kind}`, {
    method: 'PUT',
    body: JSON.stringify(draft),
    csrfToken,
  });
}

/** Convert normalized (0..1) editor points to the device's coordinate scale. */
export function scalePoints(points: Point[], scale: EditorScale): Point[] {
  return points.map((point) => ({
    x: Math.round(point.x * scale.width),
    y: Math.round(point.y * scale.height),
  }));
}

/** Convert device-scale points to normalized (0..1) canvas coordinates. */
export function normalizePoints(points: Point[], scale: EditorScale): Point[] {
  return points.map((point) => ({
    x: clamp01(point.x / scale.width),
    y: clamp01(point.y / scale.height),
  }));
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function cellFromGrid(
  gridMap: string,
  rows: number,
  columns: number,
  index: number,
): boolean {
  const perRow = Math.ceil(columns / 4);
  const row = Math.floor(index / columns);
  const column = index % columns;
  const char = gridMap[row * perRow + Math.floor(column / 4)];
  if (!char) return false;
  const value = Number.parseInt(char, 16);
  return Number.isFinite(value) && (value & (1 << (3 - (column % 4)))) !== 0;
}

export function toggleGridCell(
  gridMap: string,
  rows: number,
  columns: number,
  index: number,
): string {
  return setGridCell(gridMap, rows, columns, index, !cellFromGrid(gridMap, rows, columns, index));
}

/** Set one grid cell without touching its neighbours. */
export function setGridCell(
  gridMap: string,
  rows: number,
  columns: number,
  index: number,
  enabled: boolean,
): string {
  const perRow = Math.ceil(columns / 4);
  const row = Math.floor(index / columns);
  const column = index % columns;
  const charIndex = row * perRow + Math.floor(column / 4);
  const bit = 1 << (3 - (column % 4));
  const chars = gridMap.padEnd(rows * perRow, '0').split('');
  const value = Number.parseInt(chars[charIndex] ?? '0', 16) || 0;
  chars[charIndex] = (enabled ? value | bit : value & ~bit).toString(16);
  return chars.join('');
}

/**
 * Build a full grid map with every cell on or off. The device pads each row to
 * a whole hex character, so an 18x22 grid is 18 * ceil(22/4) = 108 characters,
 * not ceil(18 * 22 / 4) = 99.
 */
export function fullGridMap(rows: number, columns: number, on: boolean): string {
  const perRow = Math.ceil(columns / 4);
  let output = '';
  for (let row = 0; row < rows; row += 1) {
    for (let charIndex = 0; charIndex < perRow; charIndex += 1) {
      let nibble = 0;
      for (let bit = 0; bit < 4; bit += 1) {
        const column = charIndex * 4 + bit;
        if (column < columns && on) nibble |= 1 << (3 - bit);
      }
      output += nibble.toString(16);
    }
  }
  return output;
}
