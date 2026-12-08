export type RateLimitScope = 'ip' | 'username';

export type RateLimitDecision =
  { allowed: true } | { allowed: false; scope: RateLimitScope; retryAfterSeconds: number };

export interface LoginRateLimiterOptions {
  now?: () => number;
  /** Attempts allowed per IP within the window. */
  ipLimit?: number;
  ipWindowMs?: number;
  /** Failed logins allowed per username within the window. */
  userLimit?: number;
  userWindowMs?: number;
}

/**
 * Small in-memory limiter for the single-instance MVP. It tracks:
 *
 * - every login attempt by IP (so a single client cannot spray usernames), and
 * - failed logins by username (so distributed clients cannot grind one name).
 *
 * A multi-instance deployment should replace this with a shared Redis counter.
 */
export class LoginRateLimiter {
  private readonly now: () => number;
  private readonly ipLimit: number;
  private readonly ipWindowMs: number;
  private readonly userLimit: number;
  private readonly userWindowMs: number;
  private readonly ipAttempts = new Map<string, number[]>();
  private readonly usernameFailures = new Map<string, number[]>();

  constructor(options: LoginRateLimiterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ipLimit = options.ipLimit ?? 5;
    this.ipWindowMs = options.ipWindowMs ?? 60_000;
    this.userLimit = options.userLimit ?? 10;
    this.userWindowMs = options.userWindowMs ?? 15 * 60_000;
  }

  check(ip: string, username: string): RateLimitDecision {
    const now = this.now();
    const attempts = this.prune(this.ipAttempts, ip, now, this.ipWindowMs);
    if (attempts.length >= this.ipLimit) {
      return {
        allowed: false,
        scope: 'ip',
        retryAfterSeconds: retryAfter(attempts, now, this.ipWindowMs),
      };
    }

    const failures = this.prune(this.usernameFailures, username, now, this.userWindowMs);
    if (failures.length >= this.userLimit) {
      return {
        allowed: false,
        scope: 'username',
        retryAfterSeconds: retryAfter(failures, now, this.userWindowMs),
      };
    }

    return { allowed: true };
  }

  /** Record an attempt for the IP bucket, including attempts that were denied. */
  recordAttempt(ip: string): void {
    const now = this.now();
    const attempt = this.prune(this.ipAttempts, ip, now, this.ipWindowMs);
    attempt.push(now);
    this.ipAttempts.set(ip, attempt);
  }

  recordFailure(username: string): void {
    const now = this.now();
    const failures = this.prune(this.usernameFailures, username, now, this.userWindowMs);
    failures.push(now);
    this.usernameFailures.set(username, failures);
  }

  /** Clear the username failure bucket after a successful login. */
  reset(username: string): void {
    this.usernameFailures.delete(username);
  }

  clear(): void {
    this.ipAttempts.clear();
    this.usernameFailures.clear();
  }

  private prune(
    buckets: Map<string, number[]>,
    key: string,
    now: number,
    windowMs: number,
  ): number[] {
    const values = (buckets.get(key) ?? []).filter((at) => now - at < windowMs);
    if (values.length === 0) buckets.delete(key);
    else buckets.set(key, values);
    return values;
  }
}

function retryAfter(values: number[], now: number, windowMs: number): number {
  const oldest = values[0];
  if (oldest === undefined) return 1;
  return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
}
