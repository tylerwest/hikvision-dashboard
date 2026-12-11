import { describe, expect, it, vi } from 'vitest';
import { Response, type RequestInit } from 'undici';
import { IsapiClient } from '../src/isapi/client.js';
import {
  IsapiAuthError,
  IsapiDeviceError,
  IsapiHttpError,
  IsapiLockedError,
  IsapiTimeoutError,
} from '../src/isapi/errors.js';
import { NonceCache } from '../src/isapi/nonce-cache.js';

const DEVICE_CHALLENGE =
  'Digest realm="DVRNVRDVS", domain="::", qop="auth", nonce="nonce-1", opaque="", algorithm="MD5", stale="FALSE"';

const DEVICE_INFO_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<DeviceInfo version="1.0" xmlns="http://www.hikvision.com/ver20/XMLSchema">
  <model>TEST-NVR-MODEL</model>
  <deviceType>IPC</deviceType>
</DeviceInfo>`;

function headersOf(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

function makeClient(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  nonceCache = new NonceCache(),
  extra: {
    logger?: ConstructorParameters<typeof IsapiClient>[0]['logger'];
    slowRequestMs?: number;
  } = {},
): IsapiClient {
  return new IsapiClient({
    host: '192.0.2.10',
    port: 80,
    user: 'admin',
    pass: 'test-password',
    fetchImpl,
    nonceCache,
    ...extra,
  });
}

function fakeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
}

describe('IsapiClient', () => {
  it('negotiates 401 Digest and sends Digest (never Basic) on retry', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const client = makeClient(async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) {
        return new Response('', {
          status: 401,
          headers: { 'www-authenticate': DEVICE_CHALLENGE },
        });
      }
      return new Response(DEVICE_INFO_XML, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    });

    const result = await client.get<{ DeviceInfo: { model: string } }>('/ISAPI/System/deviceInfo');

    expect(result.DeviceInfo.model).toBe('TEST-NVR-MODEL');
    expect(calls).toHaveLength(2);
    expect(headersOf(calls[0]?.init).Authorization).toBeUndefined();
    expect(headersOf(calls[1]?.init).Authorization).toMatch(/^Digest /);
    expect(headersOf(calls[1]?.init).Authorization).not.toMatch(/Basic/);
    expect(calls[1]?.url).toBe('http://192.0.2.10/ISAPI/System/deviceInfo');
  });

  it('increments nc when reusing a cached nonce', async () => {
    const cache = new NonceCache();
    cache.set({ realm: 'DVRNVRDVS', nonce: 'nonce-1', qop: 'auth', algorithm: 'MD5' });
    const authorizations: string[] = [];
    const client = makeClient(async (_url, init) => {
      authorizations.push(headersOf(init).Authorization ?? '');
      return new Response(DEVICE_INFO_XML, { status: 200 });
    }, cache);

    await client.get('/ISAPI/System/deviceInfo');
    await client.get('/ISAPI/System/deviceInfo');

    expect(authorizations[0]).toContain('nc=00000001');
    expect(authorizations[1]).toContain('nc=00000002');
  });

  it('refreshes a stale nonce and retries once', async () => {
    const cache = new NonceCache();
    cache.set({ realm: 'DVRNVRDVS', nonce: 'old-nonce', qop: 'auth', algorithm: 'MD5' });
    const authorizations: string[] = [];
    let calls = 0;
    const client = makeClient(async (_url, init) => {
      calls += 1;
      authorizations.push(headersOf(init).Authorization ?? '');
      if (calls === 1) {
        return new Response('', {
          status: 401,
          headers: {
            'www-authenticate':
              'Digest realm="DVRNVRDVS", qop="auth", nonce="new-nonce", algorithm="MD5", stale="TRUE"',
          },
        });
      }
      return new Response(DEVICE_INFO_XML, { status: 200 });
    }, cache);

    await client.get('/ISAPI/System/deviceInfo');

    expect(authorizations[0]).toContain('nonce="old-nonce"');
    expect(authorizations[1]).toContain('nonce="new-nonce"');
    expect(authorizations[1]).toContain('nc=00000001');
  });

  it('serializes concurrent requests so a shared Digest nonce stays valid', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let challenges = 0;
    const usedNonces: string[] = [];
    const usedNcs: string[] = [];

    const fetchImpl = async (_url: string, init?: RequestInit) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const authorization = headersOf(init).Authorization;
        if (!authorization) {
          challenges += 1;
          return new Response('', {
            status: 401,
            headers: {
              'www-authenticate': `Digest realm="DVRNVRDVS", qop="auth", nonce="nonce-${challenges}", algorithm="MD5"`,
            },
          });
        }
        usedNonces.push(/nonce="([^"]+)"/.exec(authorization)?.[1] ?? '');
        usedNcs.push(/nc=([0-9a-f]+)/i.exec(authorization)?.[1] ?? '');
        return new Response(DEVICE_INFO_XML, { status: 200 });
      } finally {
        inFlight -= 1;
      }
    };

    const client = makeClient(fetchImpl);
    await Promise.all([
      client.get('/ISAPI/System/deviceInfo'),
      client.get('/ISAPI/System/deviceInfo'),
    ]);

    expect(maxInFlight).toBe(1);
    expect(challenges).toBe(1);
    expect(usedNonces).toHaveLength(2);
    expect(new Set(usedNonces)).toEqual(new Set(['nonce-1']));
    expect(usedNcs).toEqual(['00000001', '00000002']);
  });

  it('fails with IsapiAuthError on a second 401', async () => {
    const fetchImpl = async () =>
      new Response('', {
        status: 401,
        headers: { 'www-authenticate': DEVICE_CHALLENGE },
      });
    const client = makeClient(fetchImpl);

    await expect(client.get('/ISAPI/System/deviceInfo')).rejects.toBeInstanceOf(IsapiAuthError);
  });

  it('stops sending requests while the device reports a locked account', async () => {
    let now = 1_000_000;
    let calls = 0;
    const client = new IsapiClient({
      host: '192.0.2.10',
      user: 'admin',
      pass: 'test-password',
      now: () => now,
      fetchImpl: async (_url, init) => {
        calls += 1;
        if (calls === 2) {
          return new Response(
            '<userCheck><statusValue>401</statusValue><lockStatus>lock</lockStatus>' +
              '<unlockTime>1800</unlockTime></userCheck>',
            { status: 401 },
          );
        }
        if (!headersOf(init).Authorization || calls === 3) {
          return new Response('', {
            status: 401,
            headers: { 'www-authenticate': DEVICE_CHALLENGE },
          });
        }
        return new Response(DEVICE_INFO_XML, { status: 200 });
      },
    });

    const locked = await client.get('/ISAPI/System/deviceInfo').catch((error) => error);
    expect(locked).toBeInstanceOf(IsapiLockedError);
    expect(locked).toMatchObject({ code: 'device_locked', retryAfterSeconds: 1800 });
    expect(calls).toBe(2);

    // No socket traffic while locked.
    await expect(client.get('/ISAPI/System/deviceInfo')).rejects.toMatchObject({
      code: 'device_locked',
    });
    expect(calls).toBe(2);

    // The gate expires from the device's advertised unlock time; the stale
    // cached nonce is renegotiated and the request succeeds.
    now += 1_800_000;
    const recovered = await client.get<{ DeviceInfo: { model: string } }>(
      '/ISAPI/System/deviceInfo',
    );
    expect(recovered.DeviceInfo.model).toBe('TEST-NVR-MODEL');
    expect(calls).toBe(4);
  });

  it('sends XML content type and applies timeouts to writes', async () => {
    const cache = new NonceCache();
    cache.set({ realm: 'DVRNVRDVS', nonce: 'nonce-1', qop: 'auth', algorithm: 'MD5' });
    const calls: Array<{ init: RequestInit | undefined; body: unknown }> = [];
    const client = makeClient(async (_url, init) => {
      calls.push({ init, body: init?.body });
      return new Response('<ResponseStatus><statusCode>1</statusCode></ResponseStatus>', {
        status: 200,
      });
    }, cache);

    await client.put('/ISAPI/System/time', '<Time/>');
    await client.post('/ISAPI/ContentMgmt/search', '<CMSearchDescription/>');

    for (const call of calls) {
      expect(headersOf(call.init)['Content-Type']).toBe('application/xml');
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(calls[0]?.body).toBe('<Time/>');
    expect(calls[1]?.body).toBe('<CMSearchDescription/>');
  });

  it('surfaces an XML ResponseStatus error returned with HTTP 200', async () => {
    const cache = new NonceCache();
    cache.set({ realm: 'DVRNVRDVS', nonce: 'nonce-1', qop: 'auth', algorithm: 'MD5' });
    const client = makeClient(
      async () =>
        new Response(
          `<ResponseStatus><statusCode>4</statusCode><subStatusCode>notSupport</subStatusCode>` +
            `<statusString>notSupport</statusString></ResponseStatus>`,
          { status: 200 },
        ),
      cache,
    );

    const error = await client.get('/ISAPI/ContentMgmt/PTZCtrlProxy/channels').catch((err) => err);
    expect(error).toBeInstanceOf(IsapiDeviceError);
    expect(error).toMatchObject({
      statusCode: 4,
      subStatusCode: 'notSupport',
      kind: 'client',
      userMessage: 'This feature is not supported by the device.',
    });
  });

  it('maps a non-XML HTTP error to IsapiHttpError', async () => {
    const cache = new NonceCache();
    cache.set({ realm: 'DVRNVRDVS', nonce: 'nonce-1', qop: 'auth', algorithm: 'MD5' });
    const client = makeClient(async () => new Response('not found', { status: 404 }), cache);

    await expect(client.get('/missing')).rejects.toBeInstanceOf(IsapiHttpError);
  });

  it('maps an aborted request to IsapiTimeoutError', async () => {
    const client = makeClient(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    );

    await expect(client.get('/ISAPI/System/deviceInfo', { timeoutMs: 10 })).rejects.toBeInstanceOf(
      IsapiTimeoutError,
    );
  });

  it('streams binary responses without a timeout', async () => {
    const cache = new NonceCache();
    cache.set({ realm: 'DVRNVRDVS', nonce: 'nonce-1', qop: 'auth', algorithm: 'MD5' });
    let signal: AbortSignal | undefined | null = null;
    const client = makeClient(async (_url, init) => {
      signal = init?.signal;
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }, cache);

    const binary = await client.getBinary('/ISAPI/Streaming/channels/101/picture');
    const chunks: Buffer[] = [];
    for await (const chunk of binary.stream) {
      chunks.push(Buffer.from(chunk));
    }

    expect(binary.contentType).toBe('image/jpeg');
    expect(Buffer.concat(chunks).equals(Buffer.from([0xff, 0xd8, 0xff]))).toBe(true);
    expect(signal).toBeUndefined();
  });

  it('warns with queue wait on timeout and slow requests', async () => {
    const logger = fakeLogger();
    const slow = makeClient(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(DEVICE_INFO_XML, { status: 200 });
      },
      new NonceCache(),
      { logger, slowRequestMs: 10 },
    );
    await slow.get('/ISAPI/System/deviceInfo');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/ISAPI/System/deviceInfo', status: 200 }),
      'isapi request slow',
    );

    const timingOut = makeClient(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
      new NonceCache(),
      { logger },
    );
    await expect(
      timingOut.get('/ISAPI/System/deviceInfo', { timeoutMs: 10 }),
    ).rejects.toBeInstanceOf(IsapiTimeoutError);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'timeout', timeoutMs: 10 }),
      'isapi request timed out',
    );
  });

  it('warns on network failure with the OS cause code and no credentials', async () => {
    const logger = fakeLogger();
    const client = makeClient(
      async () => {
        const error = new Error('fetch failed', {
          cause: Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }),
        });
        throw error;
      },
      new NonceCache(),
      { logger },
    );

    await expect(client.get('/ISAPI/System/deviceInfo')).rejects.toBeInstanceOf(Error);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'network_error', causeCode: 'ECONNREFUSED' }),
      'isapi request failed',
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('test-password');
  });
});
