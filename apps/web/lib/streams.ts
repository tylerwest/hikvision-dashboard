export type StreamKind = 'main' | 'sub';

export type Transport = 'webrtc' | 'mse';

export type TileState = 'idle' | 'connecting' | 'playing' | 'error' | 'stopped';

export interface ChannelStreams {
  main: string | null;
  sub: string | null;
}

export interface ChannelStreamParams {
  codec: string | null;
  width: number | null;
  height: number | null;
  bitrateKbps: number | null;
  frameRate: number | null;
}

/** Mirrors the `GET /api/channels` contract. */
export interface LiveChannel {
  id: number;
  name: string;
  online: boolean;
  sourceIp?: string | null;
  streams: ChannelStreams;
  streamParams?: {
    main: ChannelStreamParams | null;
    sub: ChannelStreamParams | null;
  };
  snapshotUrl: string;
}

/** Mirrors the `GET /api/streams` contract. */
export interface StreamsDocument {
  publicBase: string;
  whepPath: string;
  msePath: string;
}

export const TRANSPORT_LABELS: Record<Transport, string> = {
  webrtc: 'WebRTC',
  mse: 'MSE',
};

/** Reconnect delays in milliseconds: 1s, 2s, 4s, 8s, 16s, 30s. */
export const RECONNECT_DELAYS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

export const MAX_RECONNECT_ATTEMPTS = RECONNECT_DELAYS.length;

export function streamUrl(streams: StreamsDocument, transport: Transport, source: string): string {
  const base = streams.publicBase.replace(/\/+$/, '');
  const path = transport === 'webrtc' ? streams.whepPath : streams.msePath;
  return `${base}${path}?src=${encodeURIComponent(source)}`;
}

export function snapshotFilename(name: string, date = new Date()): string {
  const safeName = name
    .trim()
    .replace(/[^\w-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const stamp = date.toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
  return `${safeName || 'channel'}_${stamp}.jpg`;
}

export function stateLabel(
  state: TileState,
  options: { stopped: boolean; idle: boolean; stalled?: boolean },
): string {
  if (options.stopped) return 'Stopped';
  if (options.idle) return 'Paused';
  switch (state) {
    case 'connecting':
      return 'Connecting';
    case 'playing':
      return options.stalled ? 'Reconnecting' : 'Live';
    case 'error':
      return 'Error';
    case 'stopped':
      return 'Stopped';
    default:
      return 'Idle';
  }
}
