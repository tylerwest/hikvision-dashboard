import { describe, expect, it } from 'vitest';
import {
  ClientEventsStore,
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
});
