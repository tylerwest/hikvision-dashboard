import pino, { type DestinationStream } from 'pino';
import { describe, expect, it } from 'vitest';
import { IsapiClient } from '../src/isapi/client.js';
import { NonceCache } from '../src/isapi/nonce-cache.js';
import { REDACT_PATHS, redactSecrets } from '../src/lib/logger.js';
import { Response } from 'undici';

function captureLogger(): { output: () => string; destination: DestinationStream } {
  const chunks: string[] = [];
  const destination: DestinationStream = {
    write(chunk: string) {
      chunks.push(chunk);
    },
  };
  return { output: () => chunks.join(''), destination };
}

describe('redactSecrets', () => {
  it('scrubs credential URLs and password assignments from free text', () => {
    const scrubbed = redactSecrets(
      'dial rtsp://admin:test-password@192.0.2.10:554/Streaming/Channels/101 timeout password=hunter2',
    );
    expect(scrubbed).not.toContain('test-password');
    expect(scrubbed).not.toContain('hunter2');
    expect(scrubbed).toContain('rtsp://[REDACTED]@192.0.2.10:554');
  });
});

describe('log redaction', () => {
  it('never serializes structured credentials', () => {
    const { output, destination } = captureLogger();
    const log = pino(
      { level: 'debug', redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } },
      destination,
    );

    log.info(
      {
        password: 'test-password',
        pass: 'test-password',
        secret: 'test-password',
        NVR_PASS: 'test-password',
        authorization: 'Digest username="admin", response="test-password"',
        req: { headers: { authorization: 'Digest username="admin", response="test-password"' } },
        statusCode: 1,
      },
      'device status',
    );

    const serialized = output();
    expect(serialized).not.toContain('test-password');
    expect(serialized).toContain('[REDACTED]');
    expect(serialized).toContain('statusCode');
  });

  it('does not log Authorization headers or credentials from the ISAPI client', async () => {
    const { output, destination } = captureLogger();
    const log = pino(
      { level: 'debug', redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } },
      destination,
    );
    const cache = new NonceCache();
    cache.set({ realm: 'DVRNVRDVS', nonce: 'nonce-1', qop: 'auth', algorithm: 'MD5' });
    const client = new IsapiClient({
      host: '192.0.2.10',
      user: 'admin',
      pass: 'test-password',
      logger: log,
      nonceCache: cache,
      fetchImpl: async () =>
        new Response('<DeviceInfo><model>TEST-NVR-MODEL</model></DeviceInfo>', { status: 200 }),
    });

    await client.get('/ISAPI/System/deviceInfo');

    const serialized = output();
    expect(serialized).not.toContain('test-password');
    expect(serialized).not.toContain('Digest');
    expect(serialized).toContain('/ISAPI/System/deviceInfo');
    expect(serialized).toContain('"status":200');
  });
});
