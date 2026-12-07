import { describe, expect, it } from 'vitest';
import {
  hashUserAgent,
  InMemorySessionStore,
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_IDLE_TTL_MS,
  sessionExpiresAt,
} from '../src/auth/session-store.js';

describe('InMemorySessionStore', () => {
  it('creates an opaque session without a password', async () => {
    const store = new InMemorySessionStore({
      now: () => 1_000,
      randomSid: () => 'sid-1',
    });

    const session = await store.create({ userName: 'admin', userAgent: 'test-agent' });

    expect(session).toMatchObject({
      sid: 'sid-1',
      userName: 'admin',
      createdAt: 1_000,
      lastSeenAt: 1_000,
      userAgentHash: hashUserAgent('test-agent'),
    });
    expect(JSON.stringify(session)).not.toContain('password');
    expect(JSON.stringify(session)).not.toContain('test-password');
  });

  it('returns a copy so callers cannot mutate stored state', async () => {
    const store = new InMemorySessionStore({ now: () => 1_000, randomSid: () => 'sid-1' });
    await store.create({ userName: 'admin' });

    const first = await store.get('sid-1');
    expect(first).not.toBeNull();
    if (first) first.userName = 'tampered';

    expect((await store.get('sid-1'))?.userName).toBe('admin');
  });

  it('touches lastSeenAt and keeps an active session alive', async () => {
    let now = 10_000;
    const store = new InMemorySessionStore({
      now: () => now,
      randomSid: () => 'sid-1',
      idleTtlMs: 1_000,
      absoluteTtlMs: 100_000,
    });
    await store.create({ userName: 'admin' });

    now += 900;
    await store.touch('sid-1');
    now += 900;

    expect(await store.get('sid-1')).not.toBeNull();
  });

  it('expires a session after the idle timeout', async () => {
    let now = 10_000;
    const store = new InMemorySessionStore({
      now: () => now,
      randomSid: () => 'sid-1',
      idleTtlMs: SESSION_IDLE_TTL_MS,
    });
    await store.create({ userName: 'admin' });

    now += SESSION_IDLE_TTL_MS;
    expect(await store.get('sid-1')).toBeNull();

    // Expired sessions are removed from the store rather than kept as tombstones.
    await store.touch('sid-1');
    expect(await store.get('sid-1')).toBeNull();
  });

  it('expires a session at the absolute timeout even when it is touched', async () => {
    let now = 10_000;
    const store = new InMemorySessionStore({
      now: () => now,
      randomSid: () => 'sid-1',
      idleTtlMs: 1_000_000,
      absoluteTtlMs: SESSION_ABSOLUTE_TTL_MS,
    });
    await store.create({ userName: 'admin' });

    now += SESSION_ABSOLUTE_TTL_MS - 1;
    await store.touch('sid-1');
    now += 1;

    expect(await store.get('sid-1')).toBeNull();
  });

  it('destroys a session', async () => {
    const store = new InMemorySessionStore({ now: () => 1_000, randomSid: () => 'sid-1' });
    await store.create({ userName: 'admin' });

    await store.destroy('sid-1');

    expect(await store.get('sid-1')).toBeNull();
  });

  it('sweeps expired sessions and keeps active ones', async () => {
    let now = 10_000;
    let counter = 0;
    const store = new InMemorySessionStore({
      now: () => now,
      randomSid: () => `sid-${(counter += 1)}`,
      idleTtlMs: 1_000,
      absoluteTtlMs: 100_000,
    });
    await store.create({ userName: 'old' });
    now += 500;
    await store.create({ userName: 'active' });

    now += 600;
    await store.sweep();

    expect(await store.get('sid-1')).toBeNull();
    expect(await store.get('sid-2')).not.toBeNull();
  });

  it('computes the earlier of the absolute and idle deadlines', () => {
    expect(sessionExpiresAt({ createdAt: 1_000, lastSeenAt: 1_500 })).toBe(
      Math.min(1_000 + SESSION_ABSOLUTE_TTL_MS, 1_500 + SESSION_IDLE_TTL_MS),
    );
    expect(sessionExpiresAt({ createdAt: 1_000, lastSeenAt: 1_000 }, 60_000, 10_000)).toBe(11_000);
  });

  it('generates a 32-byte hex session id by default', async () => {
    const store = new InMemorySessionStore();
    const session = await store.create({ userName: 'admin' });

    expect(session.sid).toMatch(/^[0-9a-f]{64}$/);
    expect(session.sid).not.toBe((await store.create({ userName: 'admin' })).sid);
  });
});

describe('hashUserAgent', () => {
  it('hashes the user agent without storing it verbatim', () => {
    const hash = hashUserAgent('Mozilla/5.0 test agent');

    expect(hash).toHaveLength(32);
    expect(hash).not.toContain('Mozilla');
    expect(hash).toBe(hashUserAgent('Mozilla/5.0 test agent'));
    expect(hash).not.toBe(hashUserAgent('another agent'));
  });

  it('tolerates a missing user agent', () => {
    expect(hashUserAgent(undefined)).toBe(hashUserAgent(''));
  });
});
