import path from 'node:path';

/**
 * Cached dashboard session shared by the Playwright projects. The file holds a
 * session cookie, never device credentials, and lives under a gitignored folder
 * outside Playwright's `test-results/` output directory (which is wiped on
 * every run).
 *
 * Reusing one session keeps device authentications to a minimum: the NVR locks
 * the account after repeated attempts, so tests must not log in per project or
 * per test.
 */
export const AUTH_STATE_FILE = path.join(process.cwd(), '.auth', 'session.json');

/**
 * Run the UI login suite on Chrome and Edge only when explicitly requested.
 * Each UI login is a real device authentication.
 */
export const fullLoginMatrix = process.env.LOGIN_MATRIX === 'full';
