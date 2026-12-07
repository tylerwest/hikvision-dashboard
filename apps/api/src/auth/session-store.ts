import { createHash, randomBytes } from 'node:crypto';

/** The authenticated dashboard operator. */
export interface DashboardSession {
  /** Opaque, random session identifier stored in the `sid` cookie. */
  sid: string;
  /** Display name for the validated device user. Never the password. */
  userName: string;
  createdAt: number;
  lastSeenAt: number;
  /** SHA-256 of the browser User-Agent, truncated for storage. */
  userAgentHash: string;
}

export interface CreateSessionInput {
  userName: string;
  userAgent?: string | undefined;
}

/**
 * Session persistence boundary. The in-memory implementation is sufficient
 * for the single-instance MVP; a multi-instance deployment must swap this for
 * a shared store (for example Redis) without changing the callers.
 */
export interface SessionStore {
  create(input: CreateSessionInput): Promise<DashboardSession>;
  get(sid: string): Promise<DashboardSession | null>;
  touch(sid: string): Promise<void>;
  destroy(sid: string): Promise<void>;
  /** Remove expired sessions so they do not accumulate between accesses. */
  sweep(): Promise<void>;
}

/** Absolute lifetime: a session cannot outlive this even if it is active. */
export const SESSION_ABSOLUTE_TTL_MS = 24 * 60 * 60 * 1000;
/** Idle lifetime: the session expires if it is not used for this long. */
export const SESSION_IDLE_TTL_MS = 8 * 60 * 60 * 1000;

export interface InMemorySessionStoreOptions {
  now?: () => number;
  randomSid?: () => string;
  absoluteTtlMs?: number;
  idleTtlMs?: number;
}

export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, DashboardSession>();
  private readonly now: () => number;
  private readonly randomSid: () => string;
  private readonly absoluteTtlMs: number;
  private readonly idleTtlMs: number;

  constructor(options: InMemorySessionStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.randomSid = options.randomSid ?? (() => randomBytes(32).toString('hex'));
    this.absoluteTtlMs = options.absoluteTtlMs ?? SESSION_ABSOLUTE_TTL_MS;
    this.idleTtlMs = options.idleTtlMs ?? SESSION_IDLE_TTL_MS;
  }

  async create(input: CreateSessionInput): Promise<DashboardSession> {
    const now = this.now();
    const session: DashboardSession = {
      sid: this.randomSid(),
      userName: input.userName,
      createdAt: now,
      lastSeenAt: now,
      userAgentHash: hashUserAgent(input.userAgent),
    };
    this.sessions.set(session.sid, session);
    return { ...session };
  }

  async get(sid: string): Promise<DashboardSession | null> {
    const session = this.sessions.get(sid);
    if (!session) return null;
    if (this.isExpired(session, this.now())) {
      this.sessions.delete(sid);
      return null;
    }
    return { ...session };
  }

  async touch(sid: string): Promise<void> {
    const session = this.sessions.get(sid);
    if (!session) return;
    const now = this.now();
    if (this.isExpired(session, now)) {
      this.sessions.delete(sid);
      return;
    }
    session.lastSeenAt = now;
  }

  async destroy(sid: string): Promise<void> {
    this.sessions.delete(sid);
  }

  async sweep(): Promise<void> {
    const now = this.now();
    for (const [sid, session] of this.sessions) {
      if (this.isExpired(session, now)) this.sessions.delete(sid);
    }
  }

  private isExpired(session: DashboardSession, now: number): boolean {
    return (
      now - session.createdAt >= this.absoluteTtlMs || now - session.lastSeenAt >= this.idleTtlMs
    );
  }
}

/**
 * The effective session deadline the browser should be told about: the earlier
 * of the absolute lifetime and the idle deadline. The UI must not promise the
 * 24 h absolute lifetime while an idle session actually expires after 8 h.
 */
export function sessionExpiresAt(
  session: Pick<DashboardSession, 'createdAt' | 'lastSeenAt'>,
  absoluteTtlMs = SESSION_ABSOLUTE_TTL_MS,
  idleTtlMs = SESSION_IDLE_TTL_MS,
): number {
  return Math.min(session.createdAt + absoluteTtlMs, session.lastSeenAt + idleTtlMs);
}

export function hashUserAgent(userAgent: string | undefined): string {
  return createHash('sha256')
    .update(userAgent ?? '')
    .digest('hex')
    .slice(0, 32);
}
