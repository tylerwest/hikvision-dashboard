import type { LoggerOptions } from 'pino';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'authorization',
  'password',
  'pass',
  'secret',
  'NVR_PASS',
  '*.authorization',
  '*.password',
  '*.pass',
  '*.secret',
];

/**
 * Scrub credential-bearing URLs and password assignments from free text
 * (child-process stderr, tailed log files) before it reaches a log line or a
 * diagnostics download. Structured fields are covered by `REDACT_PATHS`;
 * this is for text that arrives as one opaque string.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s/@:]+:[^\s/@]+@/gi, '$1://[REDACTED]@')
    .replace(/\b(password|passwd|pass|secret|authorization)\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
}

export function loggerOptions(level: string, pretty: boolean): LoggerOptions {
  return {
    level,
    base: { service: 'api' },
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
    ...(pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'SYS:standard',
              ignore: 'pid,hostname',
            },
          },
        }
      : {}),
  };
}
