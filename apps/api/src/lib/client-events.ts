/**
 * Bounded in-memory ring of browser-reported events (player failures,
 * stalls, page errors). The browser is the only witness to WebRTC/ICE and
 * stall-watchdog failures, so it reports them here; the API logs them via
 * Pino and keeps the last 200 for the diagnostics bundle. Nothing is
 * persisted: a restart starts a fresh ring.
 */
export type ClientEventValue = string | number | boolean;

export interface ClientEventInput {
  type: string;
  transport?: string;
  message?: string;
  durationMs?: number;
  data?: Record<string, ClientEventValue>;
  at?: number;
}

export interface ClientEventRecord extends ClientEventInput {
  id: number;
  receivedAt: string;
}

const MAX_EVENTS = 200;

/** Incremental live-wanted state, advanced per event by {@link transitionLiveWanted}. */
interface LiveWantedState {
  wanted: boolean;
  lastViewPath: string | null;
}

type LiveWantedEvent = Pick<ClientEventRecord, 'type' | 'message' | 'data' | 'receivedAt'>;

/**
 * Advance the live-wanted state machine by one event. Navigation,
 * visibility, and page leave are positive evidence with no recency
 * windows: a `/` view stays wanted indefinitely while the tab remains open
 * and visible. The accepted edge is stopped tiles on the live page: the
 * viewer is still on the live page, and navigating away, hiding the tab,
 * or unloading releases the signal. Events with an unparseable receivedAt
 * are skipped entirely. This is the single transition used both by the
 * store's incremental state and by {@link liveWantedFromEvents}.
 */
function transitionLiveWanted(state: LiveWantedState, event: LiveWantedEvent): LiveWantedState {
  if (!Number.isFinite(Date.parse(event.receivedAt))) return state;
  if (event.type === 'page.view') {
    const lastViewPath = typeof event.data?.path === 'string' ? event.data.path : null;
    return { lastViewPath, wanted: lastViewPath === '/' };
  }
  if (event.type === 'page.leave') {
    return { lastViewPath: null, wanted: false };
  }
  if (event.type === 'visibility') {
    return {
      lastViewPath: state.lastViewPath,
      wanted: event.message === 'visible' ? state.lastViewPath === '/' : false,
    };
  }
  // player.transport and all other types: no longer a wanted signal.
  return state;
}

export class ClientEventsStore {
  private events: ClientEventRecord[] = [];
  private nextId = 1;
  private wanted = false;
  private lastViewPath: string | null = null;

  add(input: ClientEventInput): ClientEventRecord {
    const record: ClientEventRecord = {
      ...input,
      id: this.nextId++,
      receivedAt: new Date().toISOString(),
    };
    this.events.push(record);
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS);
    }
    // Advance the held wanted state with the same transition the fold
    // uses, so ring eviction of the page.view that set the state cannot
    // flip liveActive fail-openly while tiles are still blocked.
    const next = transitionLiveWanted(
      { wanted: this.wanted, lastViewPath: this.lastViewPath },
      record,
    );
    this.wanted = next.wanted;
    this.lastViewPath = next.lastViewPath;
    return record;
  }

  list(limit = MAX_EVENTS): ClientEventRecord[] {
    return this.events.slice(-limit);
  }

  /** Whether known browser state says a viewer still wants the live page. */
  liveWanted(): boolean {
    return this.wanted;
  }

  get size(): number {
    return this.events.length;
  }
}

/**
 * Whether known browser state says a viewer still wants the live page.
 * Replays the given events through the same transition the store applies
 * incrementally in `add()`; kept for tests and back-compat. Prefer
 * `ClientEventsStore.liveWanted()` in production paths: the held state
 * survives eviction from the bounded ring.
 */
export function liveWantedFromEvents(events: ClientEventRecord[]): boolean {
  let state: LiveWantedState = { wanted: false, lastViewPath: null };
  for (const event of events) {
    state = transitionLiveWanted(state, event);
  }
  return state.wanted;
}
