import type { Transport } from '../lib/streams';

export interface PlaybackHandle {
  /** Stops the transport; resolves once teardown has settled, when asynchronous. */
  stop(): void | Promise<void>;
}

export interface PlaybackStartInput {
  video: HTMLVideoElement;
  url: string;
  signal: AbortSignal;
  /** A recorded clip ends normally instead of reconnecting like a live stream. */
  finite?: boolean;
  /** Called if the transport dies after `start` has resolved. */
  onError: (error: Error) => void;
}

export class PlayerError extends Error {
  constructor(
    readonly transport: Transport,
    message: string,
  ) {
    super(message);
    this.name = 'PlayerError';
  }
}
