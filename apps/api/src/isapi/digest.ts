import { createHash, randomBytes } from 'node:crypto';
import { IsapiAuthError } from './errors.js';

export interface DigestChallenge {
  realm: string;
  nonce: string;
  qop?: string;
  opaque?: string;
  algorithm?: string;
  stale?: boolean;
}

export interface DigestAuthorizationInput {
  method: string;
  uri: string;
  user: string;
  pass: string;
  nc?: number;
  cnonce?: string;
}

const DIGEST_START = /(?:^|,\s*)Digest\s+/i;
const FIELD = /([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
}

/**
 * Parse a (possibly merged) WWW-Authenticate header and return the Digest
 * challenge. Returns null when the header does not offer Digest.
 */
export function parseDigestChallenge(header: string | null | undefined): DigestChallenge | null {
  if (!header) return null;

  const match = DIGEST_START.exec(header);
  if (!match) return null;

  const start = match.index + match[0].length;
  let segment = header.slice(start);
  // Multiple headers can be joined with a comma. Stop before the next scheme.
  const nextScheme = /,\s*(?:Basic|Bearer|Negotiate|NTLM)\s+/i.exec(segment);
  if (nextScheme) segment = segment.slice(0, nextScheme.index);

  const fields = new Map<string, string>();
  FIELD.lastIndex = 0;
  let field: RegExpExecArray | null;
  while ((field = FIELD.exec(segment)) !== null) {
    const key = field[1]?.toLowerCase();
    if (!key || fields.has(key)) continue;
    const value = field[2] ?? field[3] ?? '';
    fields.set(key, value.replace(/\\(.)/g, '$1'));
  }

  const realm = fields.get('realm');
  const nonce = fields.get('nonce');
  if (!realm || !nonce) return null;

  const qop = fields.get('qop');
  const opaque = fields.get('opaque');
  const algorithm = fields.get('algorithm');
  const stale = fields.get('stale');

  return {
    realm,
    nonce,
    ...(qop !== undefined ? { qop } : {}),
    ...(opaque !== undefined ? { opaque } : {}),
    ...(algorithm !== undefined ? { algorithm } : {}),
    ...(stale !== undefined ? { stale: stale.toLowerCase() === 'true' } : {}),
  };
}

/**
 * Build a Digest Authorization header. Supports RFC 2069 (no qop) and
 * RFC 2617 qop=auth, with MD5 and MD5-sess. Basic auth is never produced.
 */
export function buildDigestAuthorization(
  challenge: DigestChallenge,
  input: DigestAuthorizationInput,
): string {
  const algorithm = (challenge.algorithm ?? 'MD5').toUpperCase();
  if (algorithm !== 'MD5' && algorithm !== 'MD5-SESS') {
    throw new IsapiAuthError(`Unsupported Digest algorithm: ${challenge.algorithm}`);
  }

  const cnonce = input.cnonce ?? randomBytes(8).toString('hex');
  const nc = input.nc ?? 1;
  const ncString = nc.toString(16).padStart(8, '0');

  let ha1 = md5(`${input.user}:${challenge.realm}:${input.pass}`);
  if (algorithm === 'MD5-SESS') {
    ha1 = md5(`${ha1}:${challenge.nonce}:${cnonce}`);
  }
  const ha2 = md5(`${input.method}:${input.uri}`);

  const qopTokens = (challenge.qop ?? '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);

  let response: string;
  let qop: string | undefined;
  if (qopTokens.length > 0) {
    if (!qopTokens.includes('auth')) {
      throw new IsapiAuthError(`Unsupported Digest qop: ${challenge.qop}`);
    }
    qop = 'auth';
    response = md5(`${ha1}:${challenge.nonce}:${ncString}:${cnonce}:${qop}:${ha2}`);
  } else {
    response = md5(`${ha1}:${challenge.nonce}:${ha2}`);
  }

  const parts = [
    `username="${input.user}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${input.uri}"`,
    `response="${response}"`,
  ];
  if (qop) {
    parts.push(`qop=${qop}`, `nc=${ncString}`, `cnonce="${cnonce}"`);
  }
  if (challenge.opaque !== undefined) {
    parts.push(`opaque="${challenge.opaque}"`);
  }
  parts.push(`algorithm=${algorithm === 'MD5-SESS' ? 'MD5-sess' : 'MD5'}`);

  return `Digest ${parts.join(', ')}`;
}
