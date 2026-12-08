import type { Transport } from '../lib/streams';

export interface PlaybackHandle {
  stop(): void;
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
