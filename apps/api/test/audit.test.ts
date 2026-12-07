import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonlAuditStore, auditErrorFields } from '../src/audit/store.js';
import { WriteConflictError } from '../src/write/update-isapi.js';

describe('audit store', () => {
  let dir: string;
  let path: string;
  let store: JsonlAuditStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hik-audit-store-'));
    path = join(dir, 'nested', 'audit.jsonl');
    store = new JsonlAuditStore({ path });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates the parent directory and appends one JSON line per record', async () => {
    await store.record({
      userName: 'admin',
      action: 'channel.name.write',
      target: '/ISAPI/ContentMgmt/InputProxy/channels/3',
      requestSha256: 'abc',
      afterSha256: 'def',
      result: 'success',
    });

    const text = await readFile(path, 'utf8');
    const lines = text.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      userName: 'admin',
      action: 'channel.name.write',
      result: 'success',
    });
  });

  it('never stores a request body, only hashes', async () => {
    await store.record({
      userName: 'admin',
      action: 'channel.name.write',
      target: '/target',
      requestSha256: 'hash-before',
      afterSha256: 'hash-after',
      result: 'success',
    });

    const text = await readFile(path, 'utf8');
    const parsed = JSON.parse(text.trim()) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'action',
        'afterSha256',
        'errorCode',
        'errorMessage',
        'id',
        'requestSha256',
        'result',
        'statusCode',
        'subStatusCode',
        'target',
        'ts',
        'userName',
      ].sort(),
    );
    expect(text).not.toContain('password');
  });

  it('returns newest entries first and pages them', async () => {
    for (let index = 0; index < 5; index += 1) {
      await store.record({
        userName: 'admin',
        action: `action.${index}`,
        target: `/target/${index}`,
        result: 'success',
      });
    }

    const first = await store.list({ limit: 2, offset: 0 });
    expect(first.total).toBe(5);
    expect(first.shown).toBe(5);
    expect(first.items.map((entry) => entry.action)).toEqual(['action.4', 'action.3']);

    const second = await store.list({ limit: 2, offset: 2 });
    expect(second.items.map((entry) => entry.action)).toEqual(['action.2', 'action.1']);
  });

  it('serializes concurrent appends without losing a record', async () => {
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        store.record({
          userName: 'admin',
          action: `action.${index}`,
          target: '/target',
          result: 'success',
        }),
      ),
    );

    const text = await readFile(path, 'utf8');
    expect(text.trim().split('\n')).toHaveLength(25);
  });

  it('rotates to one previous file before the append would exceed the cap', async () => {
    const small = new JsonlAuditStore({ path, maxBytes: 300 });
    for (let index = 0; index < 8; index += 1) {
      await small.record({
        userName: 'admin',
        action: `action.${index}`,
        target: '/target',
        result: 'success',
      });
    }

    const rotated = await readFile(`${path}.1`, 'utf8').catch(() => '');
    expect(rotated.length).toBeGreaterThan(0);
    const current = await readFile(path, 'utf8');
    expect(current.length).toBeLessThanOrEqual(300);
  });

  it('bounds a large-file read to the recent tail', async () => {
    const line = (index: number) =>
      JSON.stringify({
        id: `id-${index}`,
        ts: '2026-12-02T00:00:00.000Z',
        userName: 'admin',
        action: `action.${index}`,
        target: '/target',
        requestSha256: null,
        afterSha256: null,
        statusCode: null,
        subStatusCode: null,
        result: 'success',
        errorCode: null,
        errorMessage: null,
      });
    await mkdir(join(dir, 'nested'), { recursive: true });
    await writeFile(
      path,
      `${Array.from({ length: 5_000 }, (_, index) => line(index)).join('\n')}\n`,
    );

    const result = await store.list({ limit: 5, offset: 0 });

    expect(result.total).toBe(5_000);
    expect(result.shown).toBeLessThanOrEqual(2_000);
    expect(result.items[0]?.action).toBe('action.4999');
  });

  it('skips a truncated final line instead of failing the list', async () => {
    await store.record({
      userName: 'admin',
      action: 'action.0',
      target: '/target',
      result: 'success',
    });
    await writeFile(path, `${await readFile(path, 'utf8')}{"id":"broken"`, 'utf8');

    const result = await store.list({ limit: 10, offset: 0 });
    expect(result.total).toBe(1);
    expect(result.items[0]?.action).toBe('action.0');
  });

  it('makes error fields user-safe and never includes a body', () => {
    const fields = auditErrorFields(new WriteConflictError());
    expect(fields).toMatchObject({ errorCode: 'write_conflict', statusCode: null });
    expect(fields.errorMessage).not.toMatch(/password/i);
  });
});
