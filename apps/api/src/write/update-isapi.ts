import { createHash } from 'node:crypto';
import { serializeXml } from '../isapi/xml.js';

/** Minimal ISAPI surface needed by the write pipeline. */
export interface WriteClient {
  get<T>(path: string): Promise<T>;
  put<T>(path: string, body: string): Promise<T>;
}

export interface UpdateIsapiOptions<T> {
  client: WriteClient;
  path: string;
  mutate: (before: T) => T;
  /**
   * Hash returned by the editor's last read. When present, a different current
   * document means somebody else changed the device and the write is refused.
   */
  expectedHash?: string;
  /** Optional semantic verification. Defaults to a deep equality check. */
  verify?: (after: T, expected: T) => boolean;
  /**
   * Document to use when the device has no document yet (for example an NTP
   * slot that returns 404 before its first write). A read-back is still
   * required after the PUT, so this does not weaken verification.
   */
  fallback?: T;
}

export interface UpdateIsapiResult<T> {
  before: T;
  after: T;
  /** Hash of the document the write was based on. */
  hash: string;
  /** Hash of the document read back after the PUT. */
  afterHash: string;
}

/** The device changed underneath the editor; the caller must reload. */
export class WriteConflictError extends Error {
  readonly code = 'write_conflict';

  constructor(message = 'The device configuration changed. Reload and try again.') {
    super(message);
    this.name = 'WriteConflictError';
  }
}

/** The PUT was accepted but the read-back did not match the intent. */
export class WriteVerificationError extends Error {
  readonly code = 'write_verification_failed';

  constructor(message = 'The device accepted the write but the read-back did not match.') {
    super(message);
    this.name = 'WriteVerificationError';
  }
}

/**
 * Deterministic hash of a parsed XML document. Keys are sorted so attribute and
 * element ordering differences do not create false conflicts.
 */
export function hashDocument(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value === null || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) sorted[key] = sortValue(source[key]);
  return sorted;
}

async function readDocument<T>(client: WriteClient, path: string, fallback?: T): Promise<T> {
  try {
    return await client.get<T>(path);
  } catch (error) {
    if (fallback !== undefined) return structuredClone(fallback);
    throw error;
  }
}

/**
 * Safe GET → compare → mutate → PUT → verify pipeline.
 *
 * The document is read twice before the write: once to compute the hash the
 * editor was based on, and again immediately before the PUT. A mismatch at
 * either point is a `409`-shaped conflict, never a silent overwrite. The write
 * is never retried automatically.
 */
export async function updateIsapi<T>(
  options: UpdateIsapiOptions<T>,
): Promise<UpdateIsapiResult<T>> {
  const { client, path, mutate, expectedHash, verify, fallback } = options;

  const first = await readDocument(client, path, fallback);
  const firstHash = hashDocument(first);

  if (expectedHash !== undefined && expectedHash !== firstHash) {
    throw new WriteConflictError();
  }

  // Re-read immediately before writing. This closes the window between the
  // editor's read and the PUT without trusting a cached document.
  const current = await readDocument(client, path, fallback);
  const currentHash = hashDocument(current);
  if (currentHash !== firstHash) {
    throw new WriteConflictError();
  }

  const before = structuredClone(current);
  const next = mutate(current);
  const body = serializeXml(next);
  await client.put(path, body);

  const after = await client.get<T>(path);
  const matches = verify ? verify(after, next) : hashDocument(after) === hashDocument(next);
  if (!matches) {
    throw new WriteVerificationError();
  }

  return { before, after, hash: currentHash, afterHash: hashDocument(after) };
}
