/**
 * Polling cadence for web queries. Every `useQuery` interval, `staleTime`, and
 * `queryFreshness({ pollMs })` call reads one of these constants, so a view
 * cannot claim freshness on a different clock than it polls.
 */

/** Live counters that move second to second (throughput, playback cache status). */
export const FAST_MS = 2_000;

/** Device health and warnings. */
export const LIVE_MS = 10_000;

/** Channels, events, system info/time, audit, and recording days/search. */
export const STATUS_MS = 15_000;

/** Network, storage, and device users. */
export const SLOW_MS = 30_000;

/** Stream registry and device logs. */
export const METADATA_MS = 60_000;
