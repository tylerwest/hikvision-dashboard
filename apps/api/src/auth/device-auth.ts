import type { AppConfig } from '../config.js';
import { IsapiClient, type ClientLogger } from '../isapi/client.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { IsapiAuthError, IsapiHttpError, IsapiLockedError } from '../isapi/errors.js';
import { asRecord, child, findByLocalName, textValue } from '../isapi/xml.js';

/**
 * The NVR did not complete the credential check (unreachable, timed out, or
 * another device/transport failure). Distinct from wrong credentials:
 * retrying a correct password here would only risk locking the device
 * account, so the caller must not treat it as a credential failure.
 */
export class DeviceUnreachableError extends Error {
  readonly code = 'device_unreachable' as const;

  constructor(cause?: unknown) {
    super(
      'The NVR did not complete the sign-in check. Check that the device is reachable, then try again.',
      cause === undefined ? undefined : { cause },
    );
    this.name = 'DeviceUnreachableError';
  }
}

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
 * Returns `false` only when the device rejects the credentials. A locked
 * account is rethrown so the route can tell the operator to wait instead of
 * retrying, and any transport failure (unreachable, timeout, or unknown) is
 * rethrown as {@link DeviceUnreachableError} so it is never flattened into
 * an invalid-credentials result.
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
      // Log only the error code, never request headers or the password.
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code: unknown }).code)
          : 'unknown';
      if (isCredentialRejection(error)) {
        // Wrong credentials normally surface as a second 401 (IsapiAuthError).
        options.logger?.debug({ code }, 'device credential check failed');
        return false;
      }
      // Unreachable, timed out, or any other unknown device transport
      // failure: the credentials were never judged, so do not return `false`.
      options.logger?.debug({ code }, 'device credential check unreachable');
      throw new DeviceUnreachableError(error);
    }
  };
}

/**
 * True only when the device actually judged (and rejected) the credentials:
 * the Digest 401 surfaced as {@link IsapiAuthError}, or an HTTP 401.
 * Everything else (transport failures, device errors, parse errors) is
 * never a credential rejection.
 */
function isCredentialRejection(error: unknown): boolean {
  if (error instanceof IsapiAuthError) return true;
  if (error instanceof IsapiHttpError) return error.status === 401;
  return false;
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
