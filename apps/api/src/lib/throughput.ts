import { readFileSync } from 'node:fs';

/**
 * Inbound byte rate of this process's network namespace, from the kernel
 * counters in `/proc/net/dev`. In the shipped container every NVR stream
 * (live producers via go2rtc, playback, exports, downloads) arrives over
 * that one interface, so its receive rate is the rate the dashboard is
 * downloading from the NVR; browser uploads are request-sized by
 * comparison. Returns null where the counters are unavailable (host dev
 * on non-Linux), and the UI then shows no value.
 */
export type RxBytesReader = () => number | null;

export function readRxBytes(): number | null {
  try {
    return parseRxBytes(readFileSync('/proc/net/dev', 'utf8'));
  } catch {
    return null;
  }
}

/** Total receive bytes across all interfaces except loopback. */
export function parseRxBytes(text: string): number | null {
  let total = 0;
  let seen = false;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([^:\s]+):\s*(\d+)\s+/.exec(line);
    if (!match) continue;
    if (match[1] === 'lo') continue;
    const bytes = Number(match[2]);
    if (!Number.isFinite(bytes)) continue;
    total += bytes;
    seen = true;
  }
  return seen ? total : null;
}

const MAX_SAMPLE_GAP_SECONDS = 120;

/**
 * Turns cumulative receive counters into a smoothed bytes-per-second
 * rate. The first sample only establishes the baseline; a counter reset
 * (namespace recreated) likewise yields null for one sample instead of a
 * bogus rate. A failed read keeps the last rate for up to 120 seconds
 * rather than reporting a false zero; a gap over 120 seconds likewise
 * rebaselines so an idle period is not averaged into the next rate.
 */
export class RxThroughputSampler {
  private readonly read: RxBytesReader;
  private lastBytes: number | null = null;
  private lastAtMs: number | null = null;
  private lastSuccessfulReadAtMs: number | null = null;
  private rate: number | null = null;

  constructor(read: RxBytesReader = readRxBytes) {
    this.read = read;
  }

  update(nowMs: number): number | null {
    const bytes = this.read();
    if (bytes === null) {
      if (
        this.lastSuccessfulReadAtMs === null ||
        nowMs - this.lastSuccessfulReadAtMs > MAX_SAMPLE_GAP_SECONDS * 1_000
      ) {
        return null;
      }
      return this.rate;
    }
    this.lastSuccessfulReadAtMs = nowMs;
    if (this.lastBytes === null || this.lastAtMs === null) {
      this.lastBytes = bytes;
      this.lastAtMs = nowMs;
      return this.rate;
    }
    const dtSeconds = (nowMs - this.lastAtMs) / 1000;
    if (dtSeconds <= 0) return this.rate;
    if (bytes < this.lastBytes || dtSeconds > MAX_SAMPLE_GAP_SECONDS) {
      this.lastBytes = bytes;
      this.lastAtMs = nowMs;
      this.rate = null;
      return null;
    }
    const raw = (bytes - this.lastBytes) / dtSeconds;
    this.lastBytes = bytes;
    this.lastAtMs = nowMs;
    // Time-weighted smoothing (~10 s horizon), which only matters for short
    // gaps: at the ~30 s browser-poll cadence the interval averaging above
    // is what provides the smoothing.
    const alpha = 1 - Math.exp(-dtSeconds / 10);
    this.rate = this.rate === null ? raw : this.rate + (raw - this.rate) * alpha;
    return this.rate;
  }
}
