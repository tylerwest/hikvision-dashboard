import { describe, expect, it } from 'vitest';
import { LiveViewRegistry } from '../src/lib/live-view.js';
import { buildTestApp, loginWithCsrf } from './helpers.js';

describe('LiveViewRegistry', () => {
  it('counts announced viewers and expires abandoned tabs', () => {
    let now = 1_000;
    const registry = new LiveViewRegistry(() => now, 15_000);

    registry.set('tab-a', true);
    registry.set('tab-b', true);
    expect(registry.count()).toBe(2);

    registry.set('tab-a', false);
    expect(registry.count()).toBe(1);

    now += 15_000;
    expect(registry.count()).toBe(0);
  });
});

describe('live view route', () => {
  it('accepts an announced viewer and rejects a malformed body', async () => {
    const built = buildTestApp({ authenticate: async () => true });
    const { sid, csrfCookie, csrfToken } = await loginWithCsrf(built.app);

    const accepted = await built.app.inject({
      method: 'POST',
      url: '/api/live-view',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: { id: 'tab-a', active: true },
    });
    expect(accepted.statusCode).toBe(204);

    const rejected = await built.app.inject({
      method: 'POST',
      url: '/api/live-view',
      cookies: { sid, _csrf: csrfCookie },
      headers: { 'x-csrf-token': csrfToken },
      payload: { active: true },
    });
    expect(rejected.statusCode).toBe(400);
    await built.app.close();
  });
});
