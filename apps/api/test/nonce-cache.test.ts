import { describe, expect, it } from 'vitest';
import { NonceCache } from '../src/isapi/nonce-cache.js';

const challenge = (nonce: string) => ({
  realm: 'DVRNVRDVS',
  nonce,
  qop: 'auth',
  algorithm: 'MD5',
});

describe('NonceCache', () => {
  it('increments nc for each use of a nonce', () => {
    const cache = new NonceCache();
    cache.set(challenge('nonce-a'));

    expect(cache.next()?.nc).toBe(1);
    expect(cache.next()?.nc).toBe(2);
    expect(cache.next()?.nc).toBe(3);
  });

  it('resets nc when a fresh challenge is stored', () => {
    const cache = new NonceCache();
    cache.set(challenge('nonce-a'));
    expect(cache.next()?.nc).toBe(1);
    expect(cache.next()?.nc).toBe(2);

    cache.set(challenge('nonce-b'));
    const refreshed = cache.next();
    expect(refreshed?.nc).toBe(1);
    expect(refreshed?.challenge.nonce).toBe('nonce-b');
  });

  it('keeps nonces per realm and can invalidate one', () => {
    const cache = new NonceCache();
    cache.set({ ...challenge('rtsp-nonce'), realm: 'Embedded Net DVR' });
    cache.set(challenge('http-nonce'));

    expect(cache.next('Embedded Net DVR')?.challenge.nonce).toBe('rtsp-nonce');
    expect(cache.next('DVRNVRDVS')?.challenge.nonce).toBe('http-nonce');

    cache.invalidate('DVRNVRDVS');
    expect(cache.has('DVRNVRDVS')).toBe(false);
    expect(cache.has('Embedded Net DVR')).toBe(true);
  });
});
