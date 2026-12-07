import { createSocket } from 'node:dgram';
import { isIP } from 'node:net';
import { ValidationError } from '../write/validate.js';

/** Seconds between the NTP epoch (1900-01-01) and the Unix epoch. */
export const NTP_EPOCH_OFFSET_SECONDS = 2_208_988_800;
const NTP_PACKET_BYTES = 48;

export interface NtpProbeResult {
  host: string;
  port: number;
  /** Server transmit time as an ISO string. */
  serverTime: string;
  /** Positive means the NTP server is ahead of the API server. */
  offsetMs: number;
  stratum: number;
  synchronized: boolean;
}

export class NtpProbeError extends Error {
  readonly code = 'ntp_unreachable';

  constructor(message: string) {
    super(message);
    this.name = 'NtpProbeError';
  }
}

/**
 * Accept a DNS name or IPv4/IPv6 literal, never a URL or a `host:port` pair.
 * The device's NTP document has separate host and port fields.
 */
export function validateNtpHost(value: unknown): string {
  if (typeof value !== 'string') throw new ValidationError('An NTP server host is required.');
  const host = value.trim();
  if (host.length === 0) throw new ValidationError('An NTP server host is required.');
  if (host.length > 253) throw new ValidationError('The NTP server host is too long.');
  if (/[\s/\\?#@]/.test(host) || host.includes('://')) {
    throw new ValidationError('Use a host name or IP address, without a protocol or path.');
  }
  if (isIP(host) !== 0) return host;

  const labels = host.replace(/\.$/, '').split('.');
  const valid = labels.every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
  if (!valid) {
    throw new ValidationError(
      'The NTP server host is not a valid host name or IP address, for example pool.ntp.org.',
    );
  }
  return host;
}

export function validateNtpPort(value: unknown, fallback = 123): number {
  if (value === undefined || value === null || value === '') return fallback;
  const port = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ValidationError('The NTP port must be between 1 and 65535.');
  }
  return port;
}

export interface NtpServerInput {
  hostName: string;
  portNo: number;
  addressingType: 'hostname' | 'ipaddress';
}

/** Validate the body of an NTP server write and derive the addressing type. */
export function validateNtpServerInput(input: unknown): NtpServerInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ValidationError('An NTP server is required.');
  }
  const body = input as Record<string, unknown>;
  const hostName = validateNtpHost(body.hostName ?? body.host);
  const portNo = validateNtpPort(body.portNo ?? body.port);
  const detected: NtpServerInput['addressingType'] =
    isIP(hostName) !== 0 ? 'ipaddress' : 'hostname';

  const requested = body.addressingType;
  if (requested !== undefined && requested !== 'hostname' && requested !== 'ipaddress') {
    throw new ValidationError('The NTP addressing type must be hostname or ipaddress.');
  }
  if (requested === 'ipaddress' && isIP(hostName) === 0) {
    throw new ValidationError('The addressing type is ipaddress but the host is a name.');
  }

  return { hostName, portNo, addressingType: detected };
}

function unixMsToNtpTimestamp(ms: number): { seconds: number; fraction: number } {
  const totalSeconds = ms / 1000 + NTP_EPOCH_OFFSET_SECONDS;
  const seconds = Math.floor(totalSeconds);
  const fraction = Math.round((totalSeconds - seconds) * 0x1_0000_0000);
  return { seconds, fraction };
}

function readNtpTimestamp(buffer: Buffer, offset: number): number {
  const seconds = buffer.readUInt32BE(offset);
  const fraction = buffer.readUInt32BE(offset + 4);
  return (seconds - NTP_EPOCH_OFFSET_SECONDS) * 1000 + (fraction / 0x1_0000_0000) * 1000;
}

function writeNtpTimestamp(buffer: Buffer, offset: number, ms: number): void {
  const { seconds, fraction } = unixMsToNtpTimestamp(ms);
  buffer.writeUInt32BE(seconds >>> 0, offset);
  buffer.writeUInt32BE(fraction >>> 0, offset + 4);
}

/**
 * Parse one NTP server reply. Pure so the wire format is testable without a
 * live UDP server.
 */
export function parseNtpResponse(
  buffer: Buffer,
  sentAtMs: number,
  receivedAtMs: number,
): Omit<NtpProbeResult, 'host' | 'port'> {
  if (buffer.length < NTP_PACKET_BYTES) {
    throw new NtpProbeError('The NTP server returned a short packet.');
  }

  const mode = buffer.readUInt8(0) & 0x07;
  if (mode !== 4 && mode !== 5) {
    throw new NtpProbeError('The NTP server returned an unexpected packet mode.');
  }

  const stratum = buffer.readUInt8(1);
  const synchronized = stratum > 0 && stratum < 16;
  if (!synchronized) {
    throw new NtpProbeError('The NTP server is not synchronized (stratum 0 or 16).');
  }

  const transmitMs = readNtpTimestamp(buffer, 40);
  if (!Number.isFinite(transmitMs) || transmitMs < Date.UTC(2000, 0, 1)) {
    throw new NtpProbeError('The NTP server returned an invalid timestamp.');
  }

  const midpoint = sentAtMs + (receivedAtMs - sentAtMs) / 2;
  return {
    serverTime: new Date(transmitMs).toISOString(),
    offsetMs: Math.round(transmitMs - midpoint),
    stratum,
    synchronized,
  };
}

/**
 * Query one NTP server over UDP. Fails closed on timeout, malformed replies,
 * and unsynchronized servers so the UI can tell the admin the host is unusable.
 */
export function probeNtp(
  hostValue: unknown,
  portValue: unknown = 123,
  timeoutMs = 3_000,
): Promise<NtpProbeResult> {
  const host = validateNtpHost(hostValue);
  const port = validateNtpPort(portValue);

  return new Promise((resolve, reject) => {
    const socket = createSocket(isIP(host) === 6 ? 'udp6' : 'udp4');
    let settled = false;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // The socket may already be closed after an error.
      }
      callback();
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new NtpProbeError(
            `No NTP response from ${host}:${port} within ${Math.round(timeoutMs / 1000)} s.`,
          ),
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    socket.once('error', (error) => {
      finish(() => reject(new NtpProbeError(`NTP probe failed: ${error.message}`)));
    });

    socket.once('message', (message, remote) => {
      const receivedAtMs = Date.now();
      try {
        const parsed = parseNtpResponse(message, sentAtMs, receivedAtMs);
        finish(() =>
          resolve({
            host,
            port: remote.port || port,
            ...parsed,
          }),
        );
      } catch (error) {
        finish(() => reject(error));
      }
    });

    const packet = Buffer.alloc(NTP_PACKET_BYTES);
    // LI=0, version=4, mode=3 (client). The transmit field is our send time.
    packet.writeUInt8(0x23, 0);
    const sentAtMs = Date.now();
    writeNtpTimestamp(packet, 40, sentAtMs);

    socket.send(packet, port, host, (error) => {
      if (error) finish(() => reject(new NtpProbeError(`NTP probe failed: ${error.message}`)));
    });
  });
}
