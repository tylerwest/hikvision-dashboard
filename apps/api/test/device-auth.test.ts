import { describe, expect, it } from 'vitest';
import {
  createDeviceAuthenticator,
  DeviceUnreachableError,
  isUserCheckSuccess,
} from '../src/auth/device-auth.js';
import {
  IsapiAuthError,
  IsapiHttpError,
  IsapiLockedError,
  IsapiNetworkError,
  IsapiTimeoutError,
} from '../src/isapi/errors.js';
import { TEST_CONFIG } from './helpers.js';

const USER_CHECK_PATH = '/ISAPI/Security/userCheck';

function authenticatorThrowing(error: unknown) {
  return createDeviceAuthenticator(TEST_CONFIG, {
    createClient: () => ({
      async get<T>(): Promise<T> {
        throw error;
      },
    }),
  });
}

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

  it('treats a credential rejection as invalid credentials without leaking it', async () => {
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
          throw new IsapiAuthError();
        },
      }),
    });

    await expect(authenticate('admin', 'wrong')).resolves.toBe(false);
    const serialized = JSON.stringify(logs);
    expect(serialized).toContain('auth_failed');
    expect(serialized).not.toContain('wrong');
    expect(serialized).not.toContain('password');
  });

  it('classifies only credential rejections as invalid credentials', async () => {
    // Real error instances thrown by the injected client, as the real
    // IsapiClient would surface them.
    const cases: Array<{
      name: string;
      error: unknown;
      rejects: new (...args: never[]) => Error;
      resolves?: boolean;
    }> = [
      {
        name: 'IsapiAuthError',
        error: new IsapiAuthError(),
        rejects: IsapiAuthError,
        resolves: false,
      },
      {
        name: 'IsapiHttpError(401)',
        error: new IsapiHttpError(401, USER_CHECK_PATH),
        rejects: IsapiHttpError,
        resolves: false,
      },
      {
        name: 'IsapiHttpError(500)',
        error: new IsapiHttpError(500, USER_CHECK_PATH),
        rejects: DeviceUnreachableError,
      },
      {
        name: 'IsapiNetworkError',
        error: new IsapiNetworkError(USER_CHECK_PATH, new Error('connect ECONNREFUSED')),
        rejects: DeviceUnreachableError,
      },
      {
        name: 'IsapiTimeoutError',
        error: new IsapiTimeoutError(USER_CHECK_PATH, 5_000),
        rejects: DeviceUnreachableError,
      },
    ];

    for (const entry of cases) {
      const authenticate = authenticatorThrowing(entry.error);
      if (entry.resolves !== undefined) {
        await expect(authenticate('admin', 'wrong'), entry.name).resolves.toBe(entry.resolves);
      } else {
        await expect(authenticate('admin', 'wrong'), entry.name).rejects.toBeInstanceOf(
          entry.rejects,
        );
      }
    }
  });

  it('rethrows IsapiLockedError unwrapped', async () => {
    const locked = new IsapiLockedError(600);
    const authenticate = authenticatorThrowing(locked);

    await expect(authenticate('admin', 'wrong')).rejects.toBe(locked);
  });
});
