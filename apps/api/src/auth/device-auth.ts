import type { AppConfig } from '../config.js';
import { IsapiClient, type ClientLogger } from '../isapi/client.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { IsapiLockedError } from '../isapi/errors.js';
import { asRecord, child, findByLocalName, textValue } from '../isapi/xml.js';

export interface UserCheckClient {
  get<T>(path: string, options?: { timeoutMs?: number | null }): Promise<T>;
}

export interface DeviceAuthenticatorOptions {
  logger?: ClientLogger;
  /** Injectable for tests; production builds a one-shot Digest client. */
  createClient?: (username: string, password: string) => UserCheckClient;
  now?: () => number;
}

/**
 * Validate submitted credentials against the NVR with
 * `GET /ISAPI/Security/userCheck?timeStamp=<ms>`.
 *
 * The submitted password is used only for this one Digest request. It is never
 * stored in the session and never written to a log.
 *
 * Returns `false` for any device failure except a locked account, which is
 * rethrown so the route can tell the operator to wait instead of retrying.
 */
export function createDeviceAuthenticator(
  config: AppConfig,
  options: DeviceAuthenticatorOptions = {},
): (username: string, password: string) => Promise<boolean> {
  const now = options.now ?? Date.now;
  const createClient =
    options.createClient ??
    ((username: string, password: string) =>
      new IsapiClient({
        host: config.NVR_HOST,
        port: config.NVR_HTTP_PORT,
        user: username,
        pass: password,
        logger: options.logger,
      }));

  return async (username, password) => {
    try {
      const client = createClient(username, password);
      const document = await client.get(`${ENDPOINTS.userCheck}?timeStamp=${now()}`, {
        timeoutMs: 5_000,
      });
      return isUserCheckSuccess(document);
    } catch (error) {
      if (error instanceof IsapiLockedError) throw error;
      // Wrong credentials normally surface as a second 401 (IsapiAuthError).
      // Log only the error code, never request headers or the password.
      options.logger?.debug(
        {
          code:
            typeof error === 'object' && error !== null && 'code' in error
              ? String((error as { code: unknown }).code)
              : 'unknown',
        },
        'device credential check failed',
      );
      return false;
    }
  };
}

/**
 * The device answers with `<userCheck><statusValue>200</statusValue>…`.
 * Some firmware wraps the same value in `ResponseStatus`, so accept the local
 * name without assuming a prefix.
 */
export function isUserCheckSuccess(document: unknown): boolean {
  const root = asRecord(document);
  const userCheck = asRecord(child(root, 'userCheck'));
  const status =
    userCheck.statusValue !== undefined ? userCheck : findByLocalName(root, 'ResponseStatus');
  return textValue(child(status, 'statusValue')) === '200';
}
