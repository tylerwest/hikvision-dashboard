'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ChannelEditor } from '@/components/editors/channel-editor';
import { Freshness } from '@/components/shell/freshness';
import { useCanWrite } from '@/hooks/use-writes';
import { queryFreshness, useChannels } from '@/lib/query';
import { STATUS_MS } from '@/lib/refresh';
import type { ChannelStreamParams, LiveChannel } from '@/lib/streams';

export default function ChannelsPage() {
  const channels = useChannels();
  const canWrite = useCanWrite();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const online = channels.data?.filter((channel) => channel.online).length ?? 0;
  const selected = channels.data?.find((channel) => channel.id === selectedId);
  const freshness = queryFreshness(channels, { pollMs: STATUS_MS });

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Channels</h1>
          <p className="muted">All NVR channels, including offline cameras.</p>
        </div>
        <span className="pill">
          {online} / {channels.data?.length ?? '—'} online
        </span>
      </div>

      <Freshness freshness={freshness} />

      {canWrite && selected ? (
        <ChannelEditor channel={selected} onClose={() => setSelectedId(null)} />
      ) : null}

      {channels.isError ? (
        <section className="panel empty-panel" role="alert">
          <h2>Channels unavailable</h2>
          <p className="muted">The dashboard API did not return the channel list.</p>
          <button className="button" type="button" onClick={() => void channels.refetch()}>
            Try again
          </button>
        </section>
      ) : channels.isPending ? (
        <section className="panel live-loading" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Loading channels…</p>
        </section>
      ) : (
        <div className="channel-grid">
          {channels.data?.map((channel) => (
            <ChannelCard
              key={channel.id}
              channel={channel}
              editable={canWrite}
              editing={selectedId === channel.id}
              onEdit={() => setSelectedId(channel.id)}
            />
          ))}
        </div>
      )}
    </>
  );
}

function ChannelCard({
  channel,
  editable,
  editing,
  onEdit,
}: {
  channel: LiveChannel;
  editable: boolean;
  editing: boolean;
  onEdit: () => void;
}) {
  return (
    <article
      className={`panel channel-card${channel.online ? '' : ' channel-card-offline'}`}
      aria-label={`${channel.name} channel ${channel.id}`}
    >
      <div className="channel-card-head">
        <div>
          <p className="channel-id">CH {channel.id}</p>
          <h2>{channel.name}</h2>
        </div>
        <span className={`channel-state ${channel.online ? 'online' : 'offline'}`}>
          {channel.online ? 'Online' : 'Offline'}
        </span>
      </div>

      <dl className="channel-meta">
        <div>
          <dt className="stat-label">Source IP</dt>
          <dd className="detail-value">{channel.sourceIp ?? 'Unknown'}</dd>
        </div>
        <div>
          <dt className="stat-label">Main stream</dt>
          <dd className="detail-value">{streamLabel(channel.streamParams?.main)}</dd>
          <dd className="muted small">{channel.streams.main ?? 'No stream'}</dd>
        </div>
        <div>
          <dt className="stat-label">Sub stream</dt>
          <dd className="detail-value">{streamLabel(channel.streamParams?.sub)}</dd>
          <dd className="muted small">{channel.streams.sub ?? 'No stream'}</dd>
        </div>
      </dl>

      <div className="channel-card-actions">
        {channel.online ? (
          <a className="button subtle" href={channel.snapshotUrl} target="_blank" rel="noreferrer">
            Open snapshot
          </a>
        ) : (
          <button className="button subtle" type="button" disabled>
            Open snapshot
          </button>
        )}
        <button
          className={`button${editing ? '' : ' subtle'}`}
          type="button"
          onClick={onEdit}
          aria-pressed={editing}
          disabled={!editable || !channel.online}
        >
          {editing ? 'Editing' : 'Edit channel'}
        </button>
        {channel.online ? (
          <Link className="button subtle" href={`/?channel=${channel.id}`}>
            Open live view
          </Link>
        ) : (
          <button className="button subtle" type="button" disabled>
            Open live view
          </button>
        )}
      </div>
    </article>
  );
}

function streamLabel(params: ChannelStreamParams | null | undefined): string {
  if (!params) return 'Not reported';
  const resolution =
    params.width && params.height ? `${params.width}×${params.height}` : 'resolution unknown';
  const bitrate = params.bitrateKbps ? ` · ${params.bitrateKbps} kbps` : '';
  const frames = params.frameRate ? ` · ${params.frameRate} fps` : '';
  return `${params.codec ?? 'codec unknown'} ${resolution}${bitrate}${frames}`;
}
