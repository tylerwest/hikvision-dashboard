export type IsapiErrorCode =
  | 'auth_failed'
  | 'device_locked'
  | 'http_error'
  | 'device_error'
  | 'timeout'
  | 'parse_error'
  | 'network_error';

export class IsapiError extends Error {
  readonly code: IsapiErrorCode;
  readonly userMessage: string;

  constructor(code: IsapiErrorCode, message: string, userMessage: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.userMessage = userMessage;
  }
}

export class IsapiAuthError extends IsapiError {
  constructor(message = 'The device rejected the Digest credentials') {
    super('auth_failed', message, 'The device rejected the credentials.');
  }
}

/**
 * The device locked the account after repeated failed Digest attempts. This is
 * deliberately distinct from a bad password: retrying extends the lockout, so
 * callers must tell the operator to wait instead of signing in again.
 */
export class IsapiLockedError extends IsapiError {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    const seconds =
      Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? Math.min(Math.ceil(retryAfterSeconds), 86_400)
        : 60;
    super(
      'device_locked',
      `The device account is locked for ${seconds} s`,
      `The device account is locked. Wait ${Math.max(1, Math.ceil(seconds / 60))} minute(s), then sign in again; do not retry.`,
    );
    this.retryAfterSeconds = seconds;
  }
}

export class IsapiHttpError extends IsapiError {
  readonly status: number;

  constructor(status: number, path: string) {
    super(
      'http_error',
      `Device returned HTTP ${status} for ${path}`,
      `The device returned HTTP ${status}.`,
    );
    this.status = status;
  }
}

export class IsapiTimeoutError extends IsapiError {
  /**
   * Whether the request had been dispatched (sent) before the failure.
   * Heuristic: a timeout is unconfirmed — the PUT may have been dispatched
   * and the device may be rebooting under it — so the client marks it
   * `true`. Callers that must not claim success on an unconfirmed dispatch
   * (reboot) read this instead of guessing from the error type.
   */
  readonly requestDispatched?: boolean;

  constructor(path: string, timeoutMs: number, options?: { requestDispatched?: boolean }) {
    super(
      'timeout',
      `Device request timed out after ${timeoutMs} ms for ${path}`,
      'The device did not respond in time.',
    );
    this.requestDispatched = options?.requestDispatched;
  }
}

export class IsapiParseError extends IsapiError {
  constructor(path: string, cause?: unknown) {
    super(
      'parse_error',
      `Could not parse the device response for ${path}`,
      'The device returned an unreadable response.',
      { cause },
    );
  }
}

export class IsapiNetworkError extends IsapiError {
  /** OS-level cause code (ECONNREFUSED, ECONNRESET, …) when known. */
  readonly causeCode?: string;
  /**
   * Whether the request had been dispatched (sent) before the failure.
   * Heuristic: pre-dispatch failures (DNS, connect refused) carry cause
   * codes ECONNREFUSED/ENOTFOUND/EAI_AGAIN and nothing was sent;
   * post-dispatch failures (ECONNRESET, socket hang up, premature close)
   * happen after the request reached the device. Undefined when the cause
   * code says neither — callers treat that as unconfirmed, never success.
   */
  readonly requestDispatched?: boolean;

  constructor(
    path: string,
    cause?: unknown,
    options?: { causeCode?: string; requestDispatched?: boolean },
  ) {
    super('network_error', `Could not reach the device for ${path}`, 'The device is unreachable.', {
      cause,
    });
    this.causeCode = options?.causeCode;
    this.requestDispatched = options?.requestDispatched;
  }
}

export type DeviceErrorKind = 'busy' | 'device' | 'client' | 'invalid' | 'unknown';

const SUB_STATUS_MESSAGES: Record<string, string> = {
  noMemory: 'The device is out of memory.',
  serviceUnavailable: 'The device service is temporarily unavailable.',
  upgrading: 'The device is upgrading and cannot serve requests.',
  deviceBusy: 'The device is busy. Try again shortly.',
  reConnectIpc: 'The device is reconnecting to the camera.',
  '28181Uninitialized': 'The GB28181 service is not initialized.',
  notSupport: 'This feature is not supported by the device.',
  lowPrivilege: 'The device denied permission for this action.',
  badAuthorization: 'The device rejected the credentials.',
  methodNotAllowed: 'The device does not allow this operation.',
  invalidOperation: 'The device cannot perform this operation in its current state.',
  notSetHdiskRedund: 'No redundant hard disk is configured.',
};

export class IsapiDeviceError extends IsapiError {
  readonly statusCode: number;
  readonly subStatusCode: string | undefined;
  readonly statusString: string | undefined;
  readonly kind: DeviceErrorKind;
  readonly requestURL: string | undefined;

  constructor(input: {
    statusCode: number;
    subStatusCode?: string;
    statusString?: string;
    requestURL?: string;
    path?: string;
  }) {
    const kind = kindForStatus(input.statusCode);
    const safeMessage = userMessageFor(input.statusCode, input.subStatusCode);
    super(
      'device_error',
      `Device error ${input.statusCode}${
        input.subStatusCode ? `/${input.subStatusCode}` : ''
      }${input.statusString ? ` (${input.statusString})` : ''}${
        input.path ? ` for ${input.path}` : ''
      }`,
      safeMessage,
    );
    this.statusCode = input.statusCode;
    this.subStatusCode = input.subStatusCode;
    this.statusString = input.statusString;
    this.kind = kind;
    this.requestURL = input.requestURL;
  }
}

function kindForStatus(statusCode: number): DeviceErrorKind {
  switch (statusCode) {
    case 2:
      return 'busy';
    case 3:
      return 'device';
    case 4:
      return 'client';
    case 6:
      return 'invalid';
    default:
      return 'unknown';
  }
}

function userMessageFor(statusCode: number, subStatusCode?: string): string {
  if (subStatusCode && SUB_STATUS_MESSAGES[subStatusCode]) {
    return SUB_STATUS_MESSAGES[subStatusCode];
  }
  switch (statusCode) {
    case 2:
      return 'The device is busy. Try again shortly.';
    case 3:
      return 'The device reported an internal error.';
    case 4:
      return 'The device rejected the request.';
    case 6:
      return 'The device could not understand the request.';
    default:
      return 'The device returned an error.';
  }
}
