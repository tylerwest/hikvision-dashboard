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
  /** Who reported the event, when known from the session. */
  actor?: string;
}

const MAX_EVENTS = 200;
/** Drop per-watcher state long after its session could still be alive. */
const WATCHER_RETENTION_MS = 24 * 60 * 60_000;

/** A wanted state with no view/visibility/leave/heartbeat evidence this long is stale. */
export const LIVE_WANTED_TTL_MS = 90_000;

/** Incremental live-wanted state, advanced per event by {@link transitionLiveWanted}. */
interface LiveWantedState {
  wanted: boolean;
  lastViewPath: string | null;
  visible: boolean;
  lastEvidenceAtMs: number | null;
}

type LiveWantedEvent = Pick<ClientEventRecord, 'type' | 'message' | 'data' | 'receivedAt'>;

function initialLiveWantedState(): LiveWantedState {
  return {
    wanted: false,
    lastViewPath: null,
    visible: true,
    lastEvidenceAtMs: null,
  };
}

/**
 * Advance the live-wanted state machine by one event. Navigation,
 * visibility, page leave, and heartbeats are positive evidence: a `/` view
 * stays wanted while the tab remains open and visible. The accepted edge is
 * stopped tiles on the live page: the viewer is still on the live page, and
 * navigating away, hiding the tab, or unloading releases the signal. Events
 * with an unparseable receivedAt are skipped entirely. This is the single
 * transition used both by the store's incremental state and by
 * {@link liveWantedFromEvents}.
 */
function transitionLiveWanted(state: LiveWantedState, event: LiveWantedEvent): LiveWantedState {
  const atMs = Date.parse(event.receivedAt);
  if (!Number.isFinite(atMs)) return state;
  if (event.type === 'page.view') {
    const lastViewPath = typeof event.data?.path === 'string' ? event.data.path : null;
    return {
      ...state,
      lastViewPath,
      wanted: lastViewPath === '/' && state.visible,
      lastEvidenceAtMs: atMs,
    };
  }
  if (event.type === 'page.leave') {
    return { ...state, lastViewPath: null, wanted: false, lastEvidenceAtMs: atMs };
  }
  if (event.type === 'visibility') {
    const visible = event.message === 'visible';
    return {
      ...state,
      visible,
      wanted: visible && state.lastViewPath === '/',
      lastEvidenceAtMs: atMs,
    };
  }
  if (event.type === 'heartbeat') {
    return {
      ...state,
      wanted: state.visible && state.lastViewPath === '/',
      lastEvidenceAtMs: atMs,
    };
  }
  // player.transport and all other types: not a wanted signal and no freshness.
  return state;
}

interface WatcherState extends LiveWantedState {
  label?: string;
}

export interface ClientEventContext {
  /** Stable per-viewer key (the session id); never logged or stored. */
  key?: string;
  /** Loggable owner label, e.g. `admin from 192.0.2.10`. */
  label?: string;
}

export class ClientEventsStore {
  private events: ClientEventRecord[] = [];
  private nextId = 1;
  /** Per-viewer live-wanted state so one viewer cannot clear another's hold. */
  private readonly watchers = new Map<string, WatcherState>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  add(input: ClientEventInput, context: ClientEventContext = {}): ClientEventRecord {
    const nowMs = this.now();
    const record: ClientEventRecord = {
      ...input,
      id: this.nextId++,
      receivedAt: new Date(nowMs).toISOString(),
      ...(context.label ? { actor: context.label } : {}),
    };
    // Heartbeats only keep the wanted state fresh; storing them would fill
    // the diagnostics ring with liveness pings and evict real events.
    if (record.type !== 'heartbeat') {
      this.events.push(record);
      if (this.events.length > MAX_EVENTS) {
        this.events.splice(0, this.events.length - MAX_EVENTS);
      }
    }
    // Advance this viewer's held wanted state with the same transition the
    // fold uses, so ring eviction of the page.view that set the state cannot
    // flip liveActive fail-openly while tiles are still blocked.
    const key = context.key ?? 'default';
    const previous: WatcherState = this.watchers.get(key) ?? initialLiveWantedState();
    const next = transitionLiveWanted(previous, record);
    const label = context.label ?? previous.label;
    this.watchers.set(key, {
      ...next,
      ...(label ? { label } : {}),
    });
    this.pruneWatchers(nowMs, key);
    return record;
  }

  list(limit = MAX_EVENTS): ClientEventRecord[] {
    return this.events.slice(-limit);
  }

  /**
   * Whether any known browser session says a viewer still wants the live
   * page. A wanted state with no relevant event for more than
   * {@link LIVE_WANTED_TTL_MS} is stale (the browser may be gone) and stops
   * blocking background previews; a later heartbeat or visibility revives it.
   */
  liveWanted(): boolean {
    const nowMs = this.now();
    for (const state of this.watchers.values()) {
      if (this.isFresh(state, nowMs)) return true;
    }
    return false;
  }

  /** Loggable labels of the viewers currently holding the live-view gate. */
  liveWantedHolders(): string[] {
    const nowMs = this.now();
    const holders = new Set<string>();
    for (const [key, state] of this.watchers) {
      if (this.isFresh(state, nowMs)) {
        holders.add(state.label ?? (key === 'default' ? 'default' : 'unknown'));
      }
    }
    return [...holders].sort();
  }

  private isFresh(state: LiveWantedState, nowMs: number): boolean {
    return (
      state.wanted &&
      state.lastEvidenceAtMs !== null &&
      nowMs - state.lastEvidenceAtMs <= LIVE_WANTED_TTL_MS
    );
  }

  private pruneWatchers(nowMs: number, keepKey: string): void {
    for (const [key, state] of this.watchers) {
      if (key === keepKey || state.lastEvidenceAtMs === null) continue;
      if (nowMs - state.lastEvidenceAtMs > WATCHER_RETENTION_MS) this.watchers.delete(key);
    }
  }

  get size(): number {
    return this.events.length;
  }
}

/**
 * Whether known browser state says a viewer still wants the live page.
 * Replays the given events through the same transition the store applies
 * incrementally in `add()`, without the store's freshness TTL; kept for tests
 * and back-compat. Prefer `ClientEventsStore.liveWanted()` in production
 * paths: the held state survives eviction from the bounded ring.
 */
export function liveWantedFromEvents(events: ClientEventRecord[]): boolean {
  let state = initialLiveWantedState();
  for (const event of events) {
    state = transitionLiveWanted(state, event);
  }
  return state.wanted;
}
