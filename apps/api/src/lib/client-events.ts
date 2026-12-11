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

export class ClientEventsStore {
  private events: ClientEventRecord[] = [];
  private nextId = 1;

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
    return record;
  }

  list(limit = MAX_EVENTS): ClientEventRecord[] {
    return this.events.slice(-limit);
  }

  get size(): number {
    return this.events.length;
  }
}
