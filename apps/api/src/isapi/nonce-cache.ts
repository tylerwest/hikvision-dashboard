import type { DigestChallenge } from './digest.js';

interface CachedNonce {
  challenge: DigestChallenge;
  nc: number;
}

/**
 * One process-wide nonce cache. Hikvision devices key Digest by realm; this
 * device uses "DVRNVRDVS" for HTTP. `nc` is incremented for every request that
 * reuses a nonce. A new challenge (including stale=true) resets the counter.
 */
export class NonceCache {
  private readonly entries = new Map<string, CachedNonce>();
  private lastRealm: string | undefined;

  set(challenge: DigestChallenge): void {
    this.entries.set(challenge.realm, { challenge, nc: 0 });
    this.lastRealm = challenge.realm;
  }

  next(realm?: string): { challenge: DigestChallenge; nc: number } | undefined {
    const key = realm ?? this.lastRealm;
    if (!key) return undefined;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    entry.nc += 1;
    return { challenge: entry.challenge, nc: entry.nc };
  }

  has(realm?: string): boolean {
    const key = realm ?? this.lastRealm;
    return key !== undefined && this.entries.has(key);
  }

  invalidate(realm?: string): void {
    const key = realm ?? this.lastRealm;
    if (key) this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.lastRealm = undefined;
  }
}
