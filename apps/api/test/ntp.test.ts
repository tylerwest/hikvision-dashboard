import { describe, expect, it } from 'vitest';
import {
  NTP_EPOCH_OFFSET_SECONDS,
  NtpProbeError,
  parseNtpResponse,
  validateNtpHost,
  validateNtpPort,
  validateNtpServerInput,
} from '../src/lib/ntp.js';
import { ValidationError } from '../src/write/validate.js';

function ntpResponse(seconds: number, options: { stratum?: number; mode?: number } = {}): Buffer {
  const buffer = Buffer.alloc(48);
  buffer.writeUInt8(options.mode ?? 4, 0);
  buffer.writeUInt8(options.stratum ?? 2, 1);
  buffer.writeUInt32BE((seconds + NTP_EPOCH_OFFSET_SECONDS) >>> 0, 40);
  buffer.writeUInt32BE(0, 44);
  return buffer;
}

describe('NTP host and port validation', () => {
  it('accepts host names and IPv4 literals', () => {
    expect(validateNtpHost('pool.ntp.org')).toBe('pool.ntp.org');
    expect(validateNtpHost('time.cloudflare.com.')).toBe('time.cloudflare.com.');
    expect(validateNtpHost('192.0.2.11')).toBe('192.0.2.11');
    expect(validateNtpPort(undefined)).toBe(123);
    expect(validateNtpPort('1234')).toBe(1234);
  });

  it('rejects URLs, paths, and invalid ports', () => {
    expect(() => validateNtpHost('http://pool.ntp.org')).toThrow(ValidationError);
    expect(() => validateNtpHost('pool.ntp.org/path')).toThrow(ValidationError);
    expect(() => validateNtpHost('bad host')).toThrow(ValidationError);
    expect(() => validateNtpPort(0)).toThrow(ValidationError);
    expect(() => validateNtpPort(70_000)).toThrow(ValidationError);
  });

  it('derives the device addressing type', () => {
    expect(validateNtpServerInput({ hostName: 'pool.ntp.org', portNo: 123 })).toEqual({
      hostName: 'pool.ntp.org',
      portNo: 123,
      addressingType: 'hostname',
    });
    expect(validateNtpServerInput({ host: '192.0.2.11' }).addressingType).toBe('ipaddress');
  });
});

describe('parseNtpResponse', () => {
  it('reads the transmit timestamp and computes the offset', () => {
    const sent = Date.parse('2026-12-02T12:00:00.000Z');
    const received = sent + 40;
    const serverSeconds = Math.floor(sent / 1000) + 1;
    const result = parseNtpResponse(ntpResponse(serverSeconds), sent, received);

    expect(result.synchronized).toBe(true);
    expect(result.stratum).toBe(2);
    expect(result.serverTime).toBe(new Date(serverSeconds * 1000).toISOString());
    expect(result.offsetMs).toBe(serverSeconds * 1000 - (sent + 20));
  });

  it('rejects short, unsynchronized, and malformed replies', () => {
    const sent = Date.parse('2026-12-02T12:00:00.000Z');
    expect(() => parseNtpResponse(Buffer.alloc(10), sent, sent)).toThrow(NtpProbeError);
    expect(() =>
      parseNtpResponse(ntpResponse(Math.floor(sent / 1000), { stratum: 16 }), sent, sent),
    ).toThrow(/not synchronized/i);
    expect(() =>
      parseNtpResponse(ntpResponse(Math.floor(sent / 1000), { mode: 3 }), sent, sent),
    ).toThrow(/packet mode/i);
  });
});
