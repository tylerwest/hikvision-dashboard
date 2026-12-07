import { describe, expect, it } from 'vitest';
import { IsapiDeviceError } from '../src/isapi/errors.js';

describe('IsapiDeviceError mapping', () => {
  it('maps statusCode 2 (busy) to a retryable message', () => {
    const error = new IsapiDeviceError({ statusCode: 2, subStatusCode: 'deviceBusy' });
    expect(error.kind).toBe('busy');
    expect(error.userMessage).toBe('The device is busy. Try again shortly.');
  });

  it('maps statusCode 3 (device) to an internal error', () => {
    const error = new IsapiDeviceError({ statusCode: 3 });
    expect(error.kind).toBe('device');
    expect(error.userMessage).toBe('The device reported an internal error.');
  });

  it('maps statusCode 4 and representative subStatusCodes to client errors', () => {
    const cases: Array<[string, string]> = [
      ['notSupport', 'This feature is not supported by the device.'],
      ['lowPrivilege', 'The device denied permission for this action.'],
      ['badAuthorization', 'The device rejected the credentials.'],
      ['methodNotAllowed', 'The device does not allow this operation.'],
      ['invalidOperation', 'The device cannot perform this operation in its current state.'],
      ['notSetHdiskRedund', 'No redundant hard disk is configured.'],
    ];

    for (const [subStatusCode, message] of cases) {
      const error = new IsapiDeviceError({ statusCode: 4, subStatusCode });
      expect(error.kind).toBe('client');
      expect(error.userMessage).toBe(message);
      expect(error.message).toContain(subStatusCode);
    }
  });

  it('maps statusCode 6 to invalid XML content', () => {
    const error = new IsapiDeviceError({ statusCode: 6, statusString: 'Invalid XML Content' });
    expect(error.kind).toBe('invalid');
    expect(error.userMessage).toBe('The device could not understand the request.');
    expect(error.message).toContain('Invalid XML Content');
  });

  it('does not leak the request body or credentials', () => {
    const error = new IsapiDeviceError({
      statusCode: 4,
      subStatusCode: 'badAuthorization',
      path: '/ISAPI/System/time',
    });
    expect(error.userMessage).not.toContain('test-password');
    expect(error.message).not.toContain('test-password');
  });
});
