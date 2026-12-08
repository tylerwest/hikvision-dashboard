import { asArray, asRecord, child, numberValue, type XmlRecord } from '../../isapi/xml.js';
import type { EditorScale, Point } from './types.js';

/** The device did not report a coordinate scale; guessing would corrupt rules. */
export class EditorScaleError extends Error {
  readonly code = 'editor_scale_missing';

  constructor() {
    super('The device did not report a coordinate scale for this editor.');
    this.name = 'EditorScaleError';
  }
}

/**
 * Read the device's own coordinate scale from `normalizedScreenSize`. Hikvision
 * firmware uses 0..100, 0..1000, 0..10000, or the raw screen size depending on
 * the endpoint; hardcoding any one of them would put regions in the wrong place.
 */
export function readScale(document: unknown): EditorScale {
  const root = asRecord(document);
  const screen = asRecord(child(root, 'normalizedScreenSize'));
  const width = numberValue(child(screen, 'normalizedScreenWidth'));
  const height = numberValue(child(screen, 'normalizedScreenHeight'));
  if (!width || !height || width < 2 || height < 2) throw new EditorScaleError();
  return { width, height };
}

export function readPoints(container: unknown, element: string): Point[] {
  return asArray<XmlRecord>(child(asRecord(container), element)).map((point) => ({
    x: numberValue(child(point, 'positionX')) ?? 0,
    y: numberValue(child(point, 'positionY')) ?? 0,
  }));
}

export function cloneRecord(value: unknown): XmlRecord {
  return JSON.parse(JSON.stringify(value)) as XmlRecord;
}

export function ensureRecord(parent: XmlRecord, key: string): XmlRecord {
  const current = parent[key];
  if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
    return current as XmlRecord;
  }
  const created: XmlRecord = {};
  parent[key] = created;
  return created;
}
