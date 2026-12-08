import { describe, expect, it } from 'vitest';
import { buildDigestAuthorization, parseDigestChallenge } from '../src/isapi/digest.js';

const RFC_CHALLENGE = {
  realm: 'testrealm@host.com',
  nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
  qop: 'auth',
  opaque: '5ccc069c403ebaf9f0171e9517f40e41',
  algorithm: 'MD5',
};

describe('parseDigestChallenge', () => {
  it('parses the device-shaped Digest challenge', () => {
    const challenge = parseDigestChallenge(
      'Digest realm="DVRNVRDVS", domain="::", qop="auth", nonce="abc123", opaque="", algorithm="MD5", stale="FALSE"',
    );

    expect(challenge).toEqual({
      realm: 'DVRNVRDVS',
      nonce: 'abc123',
      qop: 'auth',
      opaque: '',
      algorithm: 'MD5',
      stale: false,
    });
  });

  it('parses quoted and unquoted fields', () => {
    const challenge = parseDigestChallenge(
      'Digest realm=DVRNVRDVS, nonce=14aa5c86b, qop=auth,algorithm=MD5,stale=TRUE',
    );

    expect(challenge?.realm).toBe('DVRNVRDVS');
    expect(challenge?.nonce).toBe('14aa5c86b');
    expect(challenge?.qop).toBe('auth');
    expect(challenge?.stale).toBe(true);
  });

  it('finds Digest in a merged header and ignores Basic', () => {
    const challenge = parseDigestChallenge(
      'Basic realm="DVRNVRDVS", Digest realm="DVRNVRDVS", nonce="n1", algorithm="MD5"',
    );
    expect(challenge?.realm).toBe('DVRNVRDVS');
    expect(challenge?.nonce).toBe('n1');
  });

  it('stops before a following auth scheme', () => {
    const challenge = parseDigestChallenge(
      'Digest realm="DVRNVRDVS", nonce="n1", qop="auth", Basic realm="DVRNVRDVS"',
    );
    expect(challenge).toEqual({ realm: 'DVRNVRDVS', nonce: 'n1', qop: 'auth' });
  });

  it('returns null for Basic-only or missing headers', () => {
    expect(parseDigestChallenge('Basic realm="DVRNVRDVS"')).toBeNull();
    expect(parseDigestChallenge(null)).toBeNull();
    expect(parseDigestChallenge('Digest realm="x"')).toBeNull();
  });
});

describe('buildDigestAuthorization', () => {
  it('matches the RFC 2617 qop=auth example', () => {
    const header = buildDigestAuthorization(RFC_CHALLENGE, {
      method: 'GET',
      uri: '/dir/index.html',
      user: 'Mufasa',
      pass: 'Circle Of Life',
      nc: 1,
      cnonce: '0a4f113b',
    });

    expect(header).toContain('response="6629fae49393a05397450978507c4ef1"');
    expect(header).toContain('qop=auth');
    expect(header).toContain('nc=00000001');
    expect(header).toContain('cnonce="0a4f113b"');
    expect(header).toContain('opaque="5ccc069c403ebaf9f0171e9517f40e41"');
    expect(header).toContain('algorithm=MD5');
  });

  it('matches the RFC 2069 no-qop example', () => {
    const header = buildDigestAuthorization(
      { ...RFC_CHALLENGE, qop: undefined },
      {
        method: 'GET',
        uri: '/dir/index.html',
        user: 'Mufasa',
        pass: 'Circle Of Life',
      },
    );

    expect(header).toContain('response="670fd8c2df070c60b045671b8b24ff02"');
    expect(header).not.toContain('qop=');
    expect(header).not.toContain('nc=');
  });

  it('builds a device-shaped header with qop=auth', () => {
    const header = buildDigestAuthorization(
      { realm: 'DVRNVRDVS', nonce: 'nonce123', qop: 'auth', opaque: '', algorithm: 'MD5' },
      {
        method: 'GET',
        uri: '/ISAPI/System/deviceInfo',
        user: 'admin',
        pass: 'test-password',
        nc: 1,
        cnonce: 'cnonce123',
      },
    );

    expect(header).toBe(
      'Digest username="admin", realm="DVRNVRDVS", nonce="nonce123", uri="/ISAPI/System/deviceInfo", ' +
        'response="6653c7687dc0b6258f6c03c1b63796c8", qop=auth, nc=00000001, cnonce="cnonce123", ' +
        'opaque="", algorithm=MD5',
    );
  });

  it('rejects Basic-style challenges with unsupported qop', () => {
    expect(() =>
      buildDigestAuthorization(
        { realm: 'DVRNVRDVS', nonce: 'n', qop: 'auth-int' },
        { method: 'GET', uri: '/', user: 'admin', pass: 'x' },
      ),
    ).toThrow(/Unsupported Digest qop/);
  });
});
