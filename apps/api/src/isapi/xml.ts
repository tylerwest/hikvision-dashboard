import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { IsapiParseError } from './errors.js';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  removeNSPrefix: true,
  ignoreDeclaration: true,
});

const builder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  format: false,
  suppressEmptyNode: true,
});

export type XmlRecord = Record<string, unknown>;

export function parseXml<T = XmlRecord>(xml: string, path = '<xml>'): T {
  try {
    return parser.parse(xml) as T;
  } catch (error) {
    throw new IsapiParseError(path, error);
  }
}

export function serializeXml(value: unknown): string {
  return `<?xml version="1.0" encoding="UTF-8" ?>${builder.build(value)}`;
}

export function asRecord(value: unknown): XmlRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as XmlRecord)
    : {};
}

export function asArray<T = unknown>(value: unknown): T[] {
  if (value === undefined || value === null || value === '') return [];
  return (Array.isArray(value) ? value : [value]) as T[];
}

export function child(record: unknown, name: string): unknown {
  const source = asRecord(record);
  if (name in source) return source[name];
  const key = Object.keys(source).find(
    (candidate) => candidate.toLowerCase() === name.toLowerCase(),
  );
  return key === undefined ? undefined : source[key];
}

export function textValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

export function numberValue(value: unknown): number | undefined {
  const text = textValue(value);
  if (text === undefined || text.trim() === '') return undefined;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function booleanValue(value: unknown): boolean | undefined {
  const text = textValue(value)?.trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  return undefined;
}

/** Find the first node with the given local name, at most two levels deep. */
export function findByLocalName(value: unknown, name: string): XmlRecord | undefined {
  const root = asRecord(value);
  const direct = child(root, name);
  if (direct !== undefined) return asRecord(direct);
  for (const nested of Object.values(root)) {
    const candidate = child(nested, name);
    if (candidate !== undefined) return asRecord(candidate);
  }
  return undefined;
}
