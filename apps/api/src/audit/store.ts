import { appendFile, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { IsapiDeviceError, IsapiError } from '../isapi/errors.js';
import { WriteConflictError, WriteVerificationError } from '../write/update-isapi.js';

export type AuditResult = 'success' | 'failure';

/** One changed leaf value from the device document. Secrets are redacted. */
export interface AuditChange {
  field: string;
  before: string | null;
  after: string | null;
}

/**
 * One audit record. Request bodies are deliberately absent: they can contain
 * device credentials (for example the source user name) and must never be
 * persisted. The change summary records what the operator altered without
 * storing the whole document.
 */
export interface AuditEntry {
  id: string;
  ts: string;
  userName: string;
  action: string;
  target: string;
  requestSha256: string | null;
  afterSha256: string | null;
  statusCode: string | null;
  subStatusCode: string | null;
  result: AuditResult;
  errorCode: string | null;
  errorMessage: string | null;
  /** Absent on older rows. */
  changes?: AuditChange[];
}

export interface AuditInput {
  userName: string;
  action: string;
  target: string;
  requestSha256?: string | null;
  afterSha256?: string | null;
  statusCode?: string | null;
  subStatusCode?: string | null;
  result: AuditResult;
  errorCode?: string | null;
  errorMessage?: string | null;
  changes?: AuditChange[];
}

export interface AuditListOptions {
  limit: number;
  offset: number;
}

export interface AuditListResult {
  items: AuditEntry[];
  /** All records in the active and rotated files, not just the readable tail. */
  total: number;
  /** How many records this page can page through (the tail window). */
  shown: number;
}

export interface AuditStore {
  record(input: AuditInput): Promise<AuditEntry>;
  list(options: AuditListOptions): Promise<AuditListResult>;
}

export interface AuditStoreOptions {
  path: string;
  now?: () => number;
  randomId?: () => string;
  /** Rotate to `audit.jsonl.1` before an append would exceed this size. */
  maxBytes?: number;
}

export const AUDIT_DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
/** List reads only this much of the file tail, so the page stays bounded. */
const AUDIT_READ_TAIL_BYTES = 1 * 1024 * 1024;
const AUDIT_READ_MAX_LINES = 2_000;

/**
 * Append-only JSONL audit log. One line per attempt, flushed before the route
 * responds so a crash cannot lose the record of a write. Reads are tail-first
 * because the dashboard only ever shows recent activity, and the file rotates
 * to a single `.1` file so it cannot grow without bound.
 */
export class JsonlAuditStore implements AuditStore {
  private readonly path: string;
  private readonly rotationPath: string;
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly maxBytes: number;
  private ready: Promise<void> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: AuditStoreOptions) {
    this.path = resolve(options.path);
    this.rotationPath = `${this.path}.1`;
    this.now = options.now ?? Date.now;
    this.randomId = options.randomId ?? randomUUID;
    this.maxBytes = options.maxBytes ?? AUDIT_DEFAULT_MAX_BYTES;
  }

  record(input: AuditInput): Promise<AuditEntry> {
    const entry: AuditEntry = {
      id: this.randomId(),
      ts: new Date(this.now()).toISOString(),
      userName: input.userName,
      action: input.action,
      target: input.target,
      requestSha256: input.requestSha256 ?? null,
      afterSha256: input.afterSha256 ?? null,
      statusCode: input.statusCode ?? null,
      subStatusCode: input.subStatusCode ?? null,
      result: input.result,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ?? null,
      ...(input.changes ? { changes: input.changes } : {}),
    };

    // Serialize appends within the process. The file is append-only, so a
    // concurrent external writer cannot corrupt an earlier line.
    const next = this.queue.then(async () => {
      await this.ensureFile();
      const line = `${JSON.stringify(entry)}\n`;
      const size = await fileSize(this.path);
      if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) {
        await rm(this.rotationPath, { force: true });
        await rename(this.path, this.rotationPath);
      }
      await appendFile(this.path, line, 'utf8');
      return entry;
    });
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async list(options: AuditListOptions): Promise<AuditListResult> {
    const text = await readTail(this.path, AUDIT_READ_TAIL_BYTES);
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(-AUDIT_READ_MAX_LINES);

    const items: AuditEntry[] = [];
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        items.push(JSON.parse(lines[index]!) as AuditEntry);
      } catch {
        // Skip a truncated final line rather than fail the whole view.
      }
    }

    const [total, rotated] = await Promise.all([
      countLines(this.path),
      countLines(this.rotationPath),
    ]);

    return {
      total: total + rotated,
      shown: items.length,
      items: items.slice(options.offset, options.offset + options.limit),
    };
  }

  private ensureFile(): Promise<void> {
    this.ready ??= mkdir(dirname(this.path), { recursive: true }).then(() => undefined);
    return this.ready;
  }
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/** Count entries; a truncated final line from a crash is not an entry. */
async function countLines(path: string): Promise<number> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let lines = 0;
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && 'id' in parsed) lines += 1;
    } catch {
      // Skip partial writes.
    }
  }
  return lines;
}

/**
 * Read at most `maxBytes` from the end of the file. A partial first line (when
 * the read starts mid-record) is dropped. The audit page only shows recent
 * entries, so scanning the whole historical file is unnecessary.
 */
async function readTail(path: string, maxBytes: number): Promise<string> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }

  try {
    const { size } = await handle.stat();
    if (size === 0) return '';

    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);

    let text = buffer.toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline >= 0 ? text.slice(newline + 1) : '';
    }
    return text;
  } finally {
    await handle.close();
  }
}

/** Extract the device status fields the audit view shows. */
export function auditErrorFields(error: unknown): {
  errorCode: string;
  errorMessage: string;
  statusCode: string | null;
  subStatusCode: string | null;
} {
  if (error instanceof IsapiDeviceError) {
    return {
      errorCode: error.code,
      errorMessage: error.userMessage,
      statusCode: String(error.statusCode),
      subStatusCode: error.subStatusCode ?? null,
    };
  }
  if (error instanceof WriteConflictError || error instanceof WriteVerificationError) {
    return {
      errorCode: error.code,
      errorMessage: error.message,
      statusCode: null,
      subStatusCode: null,
    };
  }
  if (error instanceof IsapiError) {
    return {
      errorCode: error.code,
      errorMessage: error.userMessage,
      statusCode: null,
      subStatusCode: null,
    };
  }
  return {
    errorCode: 'write_failed',
    errorMessage: 'The write failed.',
    statusCode: null,
    subStatusCode: null,
  };
}
