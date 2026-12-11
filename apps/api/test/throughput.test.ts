import { describe, expect, it } from 'vitest';
import { parseRxBytes, RxThroughputSampler } from '../src/lib/throughput.js';

const DEV = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 9999999 100 0 0 0 0 0 0 9999999 100 0 0 0 0 0 0',
  '  eth0: 125000000 90000 0 0 0 0 0 0 4000000 50000 0 0 0 0 0 0',
  'wlan0:  25000000 20000 0 0 0 0 0 0 1000000 9000 0 0 0 0 0 0',
].join('\n');

describe('parseRxBytes', () => {
  it('sums receive bytes across interfaces except loopback', () => {
    expect(parseRxBytes(DEV)).toBe(150_000_000);
  });

  it('returns null when no usable interface line exists', () => {
    expect(parseRxBytes('')).toBeNull();
    expect(parseRxBytes('no counters here')).toBeNull();
  });

  it('parses CRLF input', () => {
    expect(parseRxBytes(DEV.replace(/\n/g, '\r\n'))).toBe(150_000_000);
  });

  it('does not crash on a counter wider than 2^53', () => {
    const parsed = parseRxBytes(`  eth0: ${'9'.repeat(30)} 90000 0 0 0 0 0 0 0 0 0 0 0 0 0 0`);
    expect(parsed).not.toBeNull();
    expect(Number.isFinite(parsed)).toBe(true);
  });
});

describe('RxThroughputSampler', () => {
  function sampler(values: Array<number | null>) {
    let index = 0;
    return new RxThroughputSampler(() => values[Math.min(index++, values.length - 1)] ?? null);
  }

  it('returns null on the first sample, then the measured rate', () => {
    const s = sampler([0, 125_000_000]);
    expect(s.update(0)).toBeNull();
    expect(s.update(10_000)).toBe(12_500_000);
  });

  it('smooths later samples instead of chasing one burst', () => {
    const s = sampler([0, 100_000_000, 100_000_000, 300_000_000]);
    expect(s.update(0)).toBeNull();
    expect(s.update(10_000)).toBe(10_000_000);
    // No growth for 10 s: raw 0, smoothed toward 0 with alpha 1 - e^-1.
    const settled = s.update(20_000);
    expect(settled).toBeCloseTo(10_000_000 * Math.exp(-1));
    // 200 MB in the next 10 s (raw 20 MB/s) pulls the average up part-way.
    const burst = s.update(30_000);
    expect(burst).toBeGreaterThan(settled!);
    expect(burst).toBeLessThan(20_000_000);
  });

  it('returns null for one sample after a counter reset', () => {
    const s = sampler([500_000_000, 1000, 101_000]);
    expect(s.update(0)).toBeNull();
    expect(s.update(10_000)).toBeNull();
    expect(s.update(20_000)).toBe(10_000);
  });

  it('keeps the last rate when a read fails', () => {
    const s = sampler([0, 50_000_000, null]);
    expect(s.update(0)).toBeNull();
    expect(s.update(10_000)).toBe(5_000_000);
    expect(s.update(20_000)).toBe(5_000_000);
  });

  it('keeps the rate and baseline on a same-timestamp update', () => {
    const s = sampler([0, 100_000_000, 200_000_000, 300_000_000]);
    expect(s.update(0)).toBeNull();
    expect(s.update(10_000)).toBe(10_000_000);
    expect(s.update(10_000)).toBe(10_000_000);
    // Baseline is still 100 MB at 10 s, so the next interval is 200 MB / 10 s.
    expect(s.update(20_000)).toBeCloseTo(10_000_000 + 10_000_000 * (1 - Math.exp(-1)));
  });

  it('returns null when a read fails before the first sample', () => {
    const s = sampler([null, null]);
    expect(s.update(0)).toBeNull();
    expect(s.update(10_000)).toBeNull();
  });

  it('rebaselines after a gap over 120 seconds', () => {
    const s = sampler([0, 100_000_000, 200_000_000, 300_000_000]);
    expect(s.update(0)).toBeNull();
    expect(s.update(10_000)).toBe(10_000_000);
    expect(s.update(200_000)).toBeNull();
    expect(s.update(210_000)).toBe(10_000_000);
  });

  it('expires the rate when reads fail for over 120 seconds', () => {
    const s = sampler([0, 50_000_000, null, null]);
    expect(s.update(0)).toBeNull();
    expect(s.update(10_000)).toBe(5_000_000);
    expect(s.update(20_000)).toBe(5_000_000);
    expect(s.update(200_000)).toBeNull();
  });
});
