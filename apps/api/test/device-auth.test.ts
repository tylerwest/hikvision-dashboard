import { describe, expect, it } from 'vitest';
import { createDeviceAuthenticator, isUserCheckSuccess } from '../src/auth/device-auth.js';
import { TEST_CONFIG } from './helpers.js';

describe('device credential check', () => {
  it('accepts statusValue 200 from userCheck', () => {
    expect(isUserCheckSuccess({ userCheck: { statusValue: '200' } })).toBe(true);
    expect(
      isUserCheckSuccess({
        ResponseStatus: { statusCode: '1', statusString: 'OK', statusValue: '200' },
      }),
    ).toBe(true);
  });

  it('rejects any other status', () => {
    expect(isUserCheckSuccess({ userCheck: { statusValue: '401' } })).toBe(false);
    expect(isUserCheckSuccess({})).toBe(false);
    expect(isUserCheckSuccess(null)).toBe(false);
  });

  it('uses the submitted credentials for the one-shot check', async () => {
    const calls: Array<{ username: string; password: string; path: string }> = [];
    const authenticate = createDeviceAuthenticator(TEST_CONFIG, {
      now: () => 1234,
      createClient: (username, password) => ({
        async get<T>(path: string): Promise<T> {
          calls.push({ username, password, path });
          return { userCheck: { statusValue: '200' } } as T;
        },
      }),
    });

    await expect(authenticate('admin', 'test-password')).resolves.toBe(true);
    expect(calls).toEqual([
      {
        username: 'admin',
        password: 'test-password',
        path: '/ISAPI/Security/userCheck?timeStamp=1234',
      },
    ]);
  });

  it('treats device errors as invalid credentials without leaking them', async () => {
    const logs: unknown[] = [];
    const authenticate = createDeviceAuthenticator(TEST_CONFIG, {
      logger: {
        debug(...args: unknown[]) {
          logs.push(args);
        },
        info() {},
        warn() {},
        error() {},
      },
      createClient: () => ({
        async get<T>(): Promise<T> {
          throw Object.assign(new Error('401'), { code: 'isapi_auth' });
        },
      }),
    });

    await expect(authenticate('admin', 'wrong')).resolves.toBe(false);
    const serialized = JSON.stringify(logs);
    expect(serialized).toContain('isapi_auth');
    expect(serialized).not.toContain('wrong');
    expect(serialized).not.toContain('password');
  });
});
