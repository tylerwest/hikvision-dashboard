import { describe, expect, it } from 'vitest';
import {
  ClientEventsStore,
  LIVE_WANTED_TTL_MS,
  liveWantedFromEvents,
  type ClientEventRecord,
} from '../src/lib/client-events.js';

const NOW_MS = Date.parse('2026-12-12T12:00:00.000Z');

let nextId = 1;

function event(
  type: string,
  ageMs: number,
  extras?: Pick<ClientEventRecord, 'message' | 'data'>,
): ClientEventRecord {
  return {
    id: nextId++,
    type,
    message: extras?.message,
    data: extras?.data,
    receivedAt: new Date(NOW_MS - ageMs).toISOString(),
  };
}

function pageView(path: string, ageMs: number): ClientEventRecord {
  return event('page.view', ageMs, { data: { path } });
}

function pageLeave(ageMs: number): ClientEventRecord {
  return event('page.leave', ageMs);
}

function visibility(message: string, ageMs: number): ClientEventRecord {
  return event('visibility', ageMs, { message });
}

function transport(ageMs: number): ClientEventRecord {
  return event('player.transport', ageMs);
}

function heartbeat(ageMs: number): ClientEventRecord {
  return event('heartbeat', ageMs);
}

describe('liveWantedFromEvents', () => {
  it('stays wanted for a live page view however old (no expiry)', () => {
    expect(liveWantedFromEvents([pageView('/', 3_600_000)])).toBe(true);
  });

  it('ends immediately on a later non-live page view', () => {
    expect(liveWantedFromEvents([pageView('/', 60_000), pageView('/system/tasks', 5_000)])).toBe(
      false,
    );
  });

  it('ends on hidden and revives on visible while still on the live page', () => {
    expect(liveWantedFromEvents([pageView('/', 60_000), visibility('hidden', 30_000)])).toBe(false);
    expect(
      liveWantedFromEvents([
        pageView('/', 60_000),
        visibility('hidden', 30_000),
        visibility('visible', 5_000),
      ]),
    ).toBe(true);
  });

  it('is not wanted for visible with no prior view', () => {
    expect(liveWantedFromEvents([visibility('visible', 5_000)])).toBe(false);
  });

  it('ends on page.leave', () => {
    expect(liveWantedFromEvents([pageView('/', 60_000), pageLeave(5_000)])).toBe(false);
  });

  it('is not wanted for a non-live page view', () => {
    expect(liveWantedFromEvents([pageView('/playback', 30_000)])).toBe(false);
  });

  it('ignores player.transport as a wanted signal', () => {
    expect(liveWantedFromEvents([transport(5_000)])).toBe(false);
    expect(liveWantedFromEvents([pageView('/playback', 30_000), transport(5_000)])).toBe(false);
  });

  it('skips unparseable receivedAt entries entirely', () => {
    const brokenView: ClientEventRecord = {
      id: nextId++,
      type: 'page.view',
      data: { path: '/system/tasks' },
      receivedAt: 'not-a-date',
    };
    // The later NaN view must not supersede the valid live view.
    expect(liveWantedFromEvents([pageView('/', 60_000), brokenView])).toBe(true);
    expect(
      liveWantedFromEvents([
        {
          id: nextId++,
          type: 'page.view',
          data: { path: '/' },
          receivedAt: 'not-a-date',
        },
      ]),
    ).toBe(false);
  });

  it('is not wanted for empty events', () => {
    expect(liveWantedFromEvents([])).toBe(false);
  });

  it('respects visibility ordering across page.view events', () => {
    // A batch ordered hidden then page.view "/" must not set wanted.
    expect(liveWantedFromEvents([visibility('hidden', 30_000), pageView('/', 20_000)])).toBe(false);

    // A stale live view after hide stays unwanted even when the path is re-viewed.
    expect(
      liveWantedFromEvents([
        pageView('/', 60_000),
        visibility('hidden', 40_000),
        pageView('/', 30_000),
      ]),
    ).toBe(false);

    // Becoming visible again while still on the live page revives wanted.
    expect(
      liveWantedFromEvents([
        visibility('hidden', 30_000),
        pageView('/', 20_000),
        visibility('visible', 10_000),
      ]),
    ).toBe(true);
  });

  it('keeps wanted fresh on heartbeats only when visible on the live page', () => {
    expect(liveWantedFromEvents([pageView('/', 60_000), heartbeat(5_000)])).toBe(true);
    expect(
      liveWantedFromEvents([pageView('/', 60_000), visibility('hidden', 30_000), heartbeat(5_000)]),
    ).toBe(false);
    expect(liveWantedFromEvents([pageView('/', 60_000), pageLeave(10_000), heartbeat(5_000)])).toBe(
      false,
    );
  });
});

describe('ClientEventsStore.liveWanted', () => {
  it('keeps wanted after the live page.view is evicted from the ring', () => {
    const store = new ClientEventsStore();
    const view = store.add({ type: 'page.view', data: { path: '/' } });
    expect(store.liveWanted()).toBe(true);

    // More than the 200-entry ring: the page.view is evicted from list(200),
    // which a replay-from-ring read would wrongly report as not wanted.
    for (let index = 0; index < 205; index += 1) {
      store.add({ type: 'player.transport' });
    }
    expect(store.list(200).some((event) => event.id === view.id)).toBe(false);
    expect(liveWantedFromEvents(store.list(200))).toBe(false);
    expect(store.liveWanted()).toBe(true);

    store.add({ type: 'page.view', data: { path: '/system/tasks' } });
    expect(store.liveWanted()).toBe(false);
  });

  it('ends on page.leave and does not revive on a later visible', () => {
    const store = new ClientEventsStore();
    store.add({ type: 'page.view', data: { path: '/' } });
    expect(store.liveWanted()).toBe(true);

    store.add({ type: 'page.leave' });
    expect(store.liveWanted()).toBe(false);

    // Leave cleared the last view path, so becoming visible again (e.g. a
    // bfcache-less restore that only re-emits visibility) stays unwanted.
    store.add({ type: 'visibility', message: 'visible' });
    expect(store.liveWanted()).toBe(false);
  });

  it('stays unwanted when a hidden tab then reports page.view "/"', () => {
    const store = new ClientEventsStore({ now: () => NOW_MS });
    store.add({ type: 'visibility', message: 'hidden' });
    store.add({ type: 'page.view', data: { path: '/' } });
    expect(store.liveWanted()).toBe(false);
  });

  it('revives after page.view while hidden once the tab becomes visible', () => {
    const store = new ClientEventsStore({ now: () => NOW_MS });
    store.add({ type: 'visibility', message: 'hidden' });
    store.add({ type: 'page.view', data: { path: '/' } });
    expect(store.liveWanted()).toBe(false);

    store.add({ type: 'visibility', message: 'visible' });
    expect(store.liveWanted()).toBe(true);
  });

  it('clears wanted on a hidden transition', () => {
    const store = new ClientEventsStore({ now: () => NOW_MS });
    store.add({ type: 'page.view', data: { path: '/' } });
    expect(store.liveWanted()).toBe(true);

    store.add({ type: 'visibility', message: 'hidden' });
    expect(store.liveWanted()).toBe(false);
  });

  it('keeps wanted fresh on a visible heartbeat but not a hidden one', () => {
    let clock = NOW_MS;
    const store = new ClientEventsStore({ now: () => clock });
    store.add({ type: 'page.view', data: { path: '/' } });

    clock += 60_000;
    store.add({ type: 'heartbeat' });
    expect(store.liveWanted()).toBe(true);

    clock += 60_000;
    expect(store.liveWanted()).toBe(true);

    store.add({ type: 'visibility', message: 'hidden' });
    store.add({ type: 'heartbeat' });
    expect(store.liveWanted()).toBe(false);
  });

  it('expires stale wanted state after LIVE_WANTED_TTL_MS and revives on heartbeat', () => {
    let clock = NOW_MS;
    const store = new ClientEventsStore({ now: () => clock });
    store.add({ type: 'page.view', data: { path: '/' } });

    clock += LIVE_WANTED_TTL_MS;
    expect(store.liveWanted()).toBe(true);

    clock += 1;
    expect(store.liveWanted()).toBe(false);

    // A later heartbeat from the still-visible live page revives wanted.
    store.add({ type: 'heartbeat' });
    expect(store.liveWanted()).toBe(true);

    // Unrelated events do not refresh freshness.
    clock += LIVE_WANTED_TTL_MS - 1;
    store.add({ type: 'player.transport' });
    expect(store.liveWanted()).toBe(true);
    clock += 2;
    expect(store.liveWanted()).toBe(false);
  });

  it('revives stale wanted state on visibility after the TTL expires', () => {
    let clock = NOW_MS;
    const store = new ClientEventsStore({ now: () => clock });
    store.add({ type: 'page.view', data: { path: '/' } });
    store.add({ type: 'visibility', message: 'hidden' });
    clock += LIVE_WANTED_TTL_MS + 1;
    expect(store.liveWanted()).toBe(false);

    store.add({ type: 'visibility', message: 'visible' });
    expect(store.liveWanted()).toBe(true);
  });

  it('does not store heartbeats in the diagnostics ring', () => {
    const store = new ClientEventsStore({ now: () => NOW_MS });
    store.add({ type: 'page.view', data: { path: '/' } });
    for (let index = 0; index < 250; index += 1) {
      store.add({ type: 'heartbeat' });
    }
    expect(store.size).toBe(1);
    expect(store.list().map((event) => event.type)).toEqual(['page.view']);
    expect(store.liveWanted()).toBe(true);
  });

  it('tracks live-view holders per viewer session without cross-clearing', () => {
    const store = new ClientEventsStore({ now: () => NOW_MS });
    const a = { key: 'session-a', label: 'admin from 192.0.2.1' };
    const b = { key: 'session-b', label: 'admin from 192.0.2.2' };

    const record = store.add({ type: 'page.view', data: { path: '/' } }, a);
    expect(record.actor).toBe(a.label);
    expect(store.liveWantedHolders()).toEqual([a.label]);

    // B hiding or navigating away must not release A's hold.
    store.add({ type: 'visibility', message: 'hidden' }, b);
    store.add({ type: 'page.view', data: { path: '/channels' } }, b);
    expect(store.liveWanted()).toBe(true);
    expect(store.liveWantedHolders()).toEqual([a.label]);

    // B viewing live while hidden stays out until its tab is visible again.
    store.add({ type: 'page.view', data: { path: '/' } }, b);
    expect(store.liveWantedHolders()).toEqual([a.label]);
    store.add({ type: 'visibility', message: 'visible' }, b);
    expect(store.liveWantedHolders()).toEqual([a.label, b.label]);

    store.add({ type: 'visibility', message: 'hidden' }, a);
    expect(store.liveWanted()).toBe(true);
    expect(store.liveWantedHolders()).toEqual([b.label]);

    store.add({ type: 'page.leave' }, b);
    expect(store.liveWanted()).toBe(false);
    expect(store.liveWantedHolders()).toEqual([]);
  });
});
