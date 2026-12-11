import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const VALID_ENV = {
  NVR_HOST: '192.0.2.10',
  NVR_USER: 'admin',
  NVR_PASS: 'test-password',
  SESSION_SECRET: 'a'.repeat(64),
};

describe('loadConfig', () => {
  it('parses required values and applies defaults', () => {
    const config = loadConfig(VALID_ENV as NodeJS.ProcessEnv);
    expect(config.NVR_HOST).toBe('192.0.2.10');
    expect(config.NVR_HTTP_PORT).toBe(80);
    expect(config.NVR_RTSP_PORT).toBe(554);
    expect(config.PORT).toBe(3000);
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.NODE_ENV).toBe('development');
    expect(config.LOGIN_IP_LIMIT).toBe(5);
  });

  it('accepts a health poll of 0 or at least 10 seconds, rejecting in between', () => {
    expect(
      loadConfig({ ...VALID_ENV, HEALTH_POLL_SECONDS: '0' } as NodeJS.ProcessEnv)
        .HEALTH_POLL_SECONDS,
    ).toBe(0);
    expect(
      loadConfig({ ...VALID_ENV, HEALTH_POLL_SECONDS: '10' } as NodeJS.ProcessEnv)
        .HEALTH_POLL_SECONDS,
    ).toBe(10);
    expect(
      loadConfig({ ...VALID_ENV, HEALTH_POLL_SECONDS: '60' } as NodeJS.ProcessEnv)
        .HEALTH_POLL_SECONDS,
    ).toBe(60);

    let message = '';
    try {
      loadConfig({ ...VALID_ENV, HEALTH_POLL_SECONDS: '5' } as NodeJS.ProcessEnv);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('HEALTH_POLL_SECONDS');
  });

  it('accepts a bounded login IP limit override for test runs', () => {
    const config = loadConfig({ ...VALID_ENV, LOGIN_IP_LIMIT: '100' } as NodeJS.ProcessEnv);
    expect(config.LOGIN_IP_LIMIT).toBe(100);
  });

  it('fails fast and names every missing required variable', () => {
    let message = '';
    try {
      loadConfig({} as NodeJS.ProcessEnv);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    for (const name of ['NVR_HOST', 'NVR_USER', 'NVR_PASS', 'SESSION_SECRET']) {
      expect(message).toContain(name);
    }
  });

  it('rejects a short SESSION_SECRET without echoing its value', () => {
    const secret = 'too-short';
    let message = '';
    try {
      loadConfig({ ...VALID_ENV, SESSION_SECRET: secret } as NodeJS.ProcessEnv);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('SESSION_SECRET');
    expect(message).not.toContain(secret);
  });
});
