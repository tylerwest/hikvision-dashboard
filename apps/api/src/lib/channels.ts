import type { BinaryResponse, RequestOptions } from '../isapi/client.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import {
  asArray,
  asRecord,
  booleanValue,
  child,
  numberValue,
  textValue,
  type XmlRecord,
} from '../isapi/xml.js';

/** Minimal ISAPI surface shared by the health, channel, and snapshot routes. */
export interface LiveClient {
  get<T>(path: string, options?: RequestOptions): Promise<T>;
  getBinary(path: string): Promise<BinaryResponse>;
}

export interface DeviceChannel {
  id: number;
  name: string;
  online: boolean;
  /** Camera IP from the proxy descriptor; shown on `/channels`. */
  sourceIp: string | null;
  /** Streaming proxy IDs reported by the device, for example `[101, 102]`. */
  streamIds: number[];
}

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

export interface ChannelStreamParamsPair {
  main: ChannelStreamParams | null;
  sub: ChannelStreamParams | null;
}

export interface ChannelInfo {
  id: number;
  name: string;
  online: boolean;
  sourceIp: string | null;
  /** Device streaming IDs; internal only and never returned to the browser. */
  streamIds: number[];
  streams: ChannelStreams;
  streamParams: ChannelStreamParamsPair;
  snapshotUrl: string;
}

/** Public channel shape returned by `GET /api/channels`. */
export type PublicChannel = Omit<ChannelInfo, 'streamIds'>;

export interface ChannelServiceOptions {
  ttlMs?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 10_000;

/**
 * Read proxy-channel status and names once per TTL. The live page polls this
 * every minute (and health every 30 s), so a 10 s cache keeps the NVR away from
 * duplicate metadata requests without making online/offline state feel stale.
 */
export class ChannelService {
  private readonly client: LiveClient;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private cached: ChannelInfo[] | undefined;
  private cachedAt = 0;
  private inflight: Promise<ChannelInfo[]> | undefined;
  private describedCache: PublicChannel[] | undefined;
  private describedAt = 0;
  private describedInflight: Promise<PublicChannel[]> | undefined;

  constructor(client: LiveClient, options: ChannelServiceOptions = {}) {
    this.client = client;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  async list(): Promise<ChannelInfo[]> {
    const now = this.now();
    if (this.cached && now - this.cachedAt < this.ttlMs) {
      return this.cached;
    }
    if (this.inflight) {
      return this.inflight;
    }

    this.inflight = this.fetch()
      .then((channels) => {
        this.cached = channels;
        this.cachedAt = this.now();
        return channels;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }

  async get(id: number): Promise<ChannelInfo | undefined> {
    const channels = await this.list();
    return channels.find((channel) => channel.id === id);
  }

  /**
   * Public channel list with source IP and stream parameters. Stream details
   * are cached longer (30 s) than the online/offline status because the
   * encoding profile changes rarely and this NVR is slow.
   */
  async describe(): Promise<PublicChannel[]> {
    const now = this.now();
    if (this.describedCache && now - this.describedAt < this.ttlMs * 3) {
      return this.describedCache;
    }
    if (this.describedInflight) return this.describedInflight;

    this.describedInflight = this.buildDescribed()
      .then((channels) => {
        this.describedCache = channels;
        this.describedAt = this.now();
        return channels;
      })
      .finally(() => {
        this.describedInflight = undefined;
      });
    return this.describedInflight;
  }

  invalidate(): void {
    this.cached = undefined;
    this.cachedAt = 0;
    this.describedCache = undefined;
    this.describedAt = 0;
  }

  private async buildDescribed(): Promise<PublicChannel[]> {
    const channels = await this.list();
    return Promise.all(
      channels.map(async (channel) => {
        if (!channel.online || channel.streamIds.length === 0) return toPublicChannel(channel);

        const [mainDocument, subDocument] = await Promise.all(
          channel.streamIds
            .slice(0, 2)
            .map((streamId) =>
              this.client.get(`/ISAPI/Streaming/channels/${streamId}`).catch(() => undefined),
            ),
        );

        return toPublicChannel({
          ...channel,
          streamParams: {
            main: parseStreamParams(mainDocument),
            sub: parseStreamParams(subDocument),
          },
        });
      }),
    );
  }

  private async fetch(): Promise<ChannelInfo[]> {
    const [statusDocument, channelDocument] = await Promise.all([
      this.client.get(ENDPOINTS.channelsStatus),
      this.client.get(ENDPOINTS.channels),
    ]);

    return parseDeviceChannels(statusDocument, channelDocument).map(toChannelInfo);
  }
}

export function parseDeviceChannels(
  statusDocument: unknown,
  channelDocument: unknown,
): DeviceChannel[] {
  const names = channelNames(channelDocument);
  const statuses = asArray<XmlRecord>(
    asRecord(asRecord(statusDocument).InputProxyChannelStatusList).InputProxyChannelStatus,
  );

  return statuses
    .map((status): DeviceChannel | null => {
      const id = numberValue(child(status, 'id'));
      if (id === undefined) return null;

      const streamIds = asArray(
        asRecord(child(status, 'streamingProxyChannelIdList')).streamingProxyChannelId,
      )
        .map(numberValue)
        .filter((streamId): streamId is number => streamId !== undefined);

      const source = asRecord(child(status, 'sourceInputPortDescriptor'));

      return {
        id,
        name: names.get(id) ?? `Camera ${id}`,
        online: booleanValue(child(status, 'online')) === true,
        sourceIp: textValue(child(source, 'ipAddress')) ?? null,
        streamIds,
      };
    })
    .filter((channel): channel is DeviceChannel => channel !== null);
}

export function toChannelInfo(channel: DeviceChannel): ChannelInfo {
  const [mainStreamId, subStreamId] = channel.streamIds;
  return {
    id: channel.id,
    name: channel.name,
    online: channel.online,
    sourceIp: channel.sourceIp,
    streamIds: channel.streamIds,
    streams: {
      main: channel.online && mainStreamId !== undefined ? `ch${channel.id}_main` : null,
      sub: channel.online && subStreamId !== undefined ? `ch${channel.id}_sub` : null,
    },
    streamParams: { main: null, sub: null },
    snapshotUrl: `/api/channels/${channel.id}/snapshot`,
  };
}

export function toPublicChannel(channel: ChannelInfo): PublicChannel {
  const { streamIds: _streamIds, ...publicChannel } = channel;
  return publicChannel;
}

export function parseStreamParams(document: unknown): ChannelStreamParams | null {
  if (document === undefined) return null;
  const root = asRecord(asRecord(document).StreamingChannel);
  const video = asRecord(child(root, 'Video'));
  const codec = textValue(child(video, 'videoCodecType'));
  const width = numberValue(child(video, 'videoResolutionWidth'));
  const height = numberValue(child(video, 'videoResolutionHeight'));
  const bitrateKbps = numberValue(child(video, 'vbrUpperCap'));
  const rawFrameRate = numberValue(child(video, 'maxFrameRate'));
  const frameRate = rawFrameRate !== undefined && rawFrameRate > 0 ? rawFrameRate : null;

  if (!codec && width === undefined && height === undefined) return null;
  return {
    codec: codec ?? null,
    width: width ?? null,
    height: height ?? null,
    bitrateKbps: bitrateKbps ?? null,
    frameRate,
  };
}

function channelNames(document: unknown): Map<number, string> {
  const names = new Map<number, string>();
  const channels = asArray<XmlRecord>(
    asRecord(asRecord(document).InputProxyChannelList).InputProxyChannel,
  );
  for (const channel of channels) {
    const id = numberValue(child(channel, 'id'));
    const name = textValue(child(channel, 'name'));
    if (id !== undefined && name) names.set(id, name);
  }
  return names;
}
