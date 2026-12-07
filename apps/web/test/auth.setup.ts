import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, request as newRequest, test as setup } from '@playwright/test';
import { AUTH_STATE_FILE } from './auth-state';

const apiUrl = (process.env.API_ORIGIN ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');

/**
 * The NVR locks its account after repeated failed logins and throttles rapid
 * ones, so the whole suite authenticates through this one setup step:
 *
 * 1. reuse the cached session when the API still accepts it (no device call),
 * 2. otherwise log in exactly once and cache the cookie for every project.
 */
async function cachedSessionStillValid(): Promise<boolean> {
  try {
    const state = JSON.parse(await readFile(AUTH_STATE_FILE, 'utf8'));
    const context = await newRequest.newContext({ baseURL: apiUrl, storageState: state });
    const response = await context.get('/api/session');
    await context.dispose();
    return response.ok();
  } catch {
    return false;
  }
}

setup('reuse or create one dashboard session', async () => {
  const username = process.env.NVR_USER;
  const password = process.env.NVR_PASS;
  setup.skip(!username || !password, 'NVR_USER and NVR_PASS are required for the live suites');

  if (await cachedSessionStillValid()) return;

  const context = await newRequest.newContext({ baseURL: apiUrl });
  const response = await context.post('/api/session', {
    data: { username, password },
    headers: { 'content-type': 'application/json' },
  });

  expect(
    response.status(),
    'the single setup login must succeed; check NVR_USER/NVR_PASS and the device lockout state',
  ).toBe(200);

  const state = await context.storageState();
  await context.dispose();

  await mkdir(path.dirname(AUTH_STATE_FILE), { recursive: true });
  await writeFile(AUTH_STATE_FILE, JSON.stringify(state, null, 2));
});
