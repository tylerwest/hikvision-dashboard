'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useRollbackOnError } from '@/hooks/use-editor';
import { useChannelNameWrite, useStreamWrite } from '@/hooks/use-writes';
import { apiFetch } from '@/lib/api';
import { queryKeys } from '@/lib/query';
import type { EditorKind } from '@/lib/write/editors';
import { ALLOWED_RESOLUTIONS } from '@/lib/write/streams';
import type { ChannelStreamParams, LiveChannel, StreamKind } from '@/lib/streams';
import { FieldRuleEditor } from './field-rule';
import { LineRuleEditor } from './line-rule';
import { MotionGridEditor } from './motion-grid';
import { OsdEditor } from './osd-editor';
import { PrivacyMaskEditor } from './privacy-mask';
import { RecordingPlanEditor } from './recording-plan';

type Tab = 'name' | 'main' | 'sub' | 'recording' | EditorKind;

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'name', label: 'Name' },
  { id: 'main', label: 'Main stream' },
  { id: 'sub', label: 'Sub stream' },
  { id: 'recording', label: 'Recording' },
  { id: 'motion', label: 'Motion' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'line', label: 'Line' },
  { id: 'field', label: 'Field' },
  { id: 'osd', label: 'OSD' },
];

export function ChannelEditor({ channel, onClose }: { channel: LiveChannel; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('name');

  return (
    <section className="panel channel-editor" aria-label={`Edit ${channel.name}`}>
      <div className="panel-heading">
        <div>
          <p className="eyebrow">Channel {channel.id}</p>
          <h2>Edit {channel.name}</h2>
        </div>
        <button className="button subtle" type="button" onClick={onClose}>
          Close editor
        </button>
      </div>

      <div className="editor-tabs" role="tablist" aria-label="Channel editors">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            className={`button subtle${tab === entry.id ? ' region-tab-active' : ''}`}
            onClick={() => setTab(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {tab === 'name' ? <ChannelNameForm channel={channel} /> : null}
      {tab === 'main' ? (
        <StreamForm channel={channel} kind="main" params={channel.streamParams?.main ?? null} />
      ) : null}
      {tab === 'sub' ? (
        <StreamForm channel={channel} kind="sub" params={channel.streamParams?.sub ?? null} />
      ) : null}
      {tab === 'recording' ? <RecordingPlanEditor channel={channel.id} /> : null}
      {tab === 'motion' ? <MotionGridEditor channel={channel.id} /> : null}
      {tab === 'privacy' ? <PrivacyMaskEditor channel={channel.id} /> : null}
      {tab === 'line' ? <LineRuleEditor channel={channel.id} /> : null}
      {tab === 'field' ? <FieldRuleEditor channel={channel.id} /> : null}
      {tab === 'osd' ? <OsdEditor channel={channel.id} /> : null}
    </section>
  );
}

function ChannelNameForm({ channel }: { channel: LiveChannel }) {
  const [name, setName] = useState(channel.name);
  const write = useChannelNameWrite(channel.id);
  useRollbackOnError(() => setName(channel.name), write.isError, write.submittedAt);
  const dirty = name.trim() !== channel.name && name.trim().length > 0;

  return (
    <form
      className="editor-panel"
      onSubmit={(event) => {
        event.preventDefault();
        if (dirty) write.mutate({ name: name.trim() });
      }}
    >
      <h2>Channel name</h2>
      <p className="muted small">
        The name is stored on the NVR proxy-channel document. Everything else in that document is
        preserved.
      </p>
      <label className="field">
        <span>Name</span>
        <input
          type="text"
          maxLength={64}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <div className="editor-row">
        <button className="button primary" type="submit" disabled={!dirty || write.isPending}>
          {write.isPending ? 'Saving…' : 'Save name'}
        </button>
        {write.isError ? (
          <span className="form-error" role="alert">
            {errorText(write.error)}
          </span>
        ) : write.isSuccess ? (
          <span className="form-status">Name saved and verified.</span>
        ) : null}
      </div>
    </form>
  );
}

function isKnownValue(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function StreamRetryButton() {
  const queryClient = useQueryClient();
  const [checking, setChecking] = useState(false);

  return (
    <button
      className="button"
      type="button"
      disabled={checking}
      onClick={() => {
        setChecking(true);
        void apiFetch<LiveChannel[]>('/api/channels?refresh=1')
          .then((channels) => queryClient.setQueryData(queryKeys.channels, channels))
          .catch(() => undefined)
          .finally(() => setChecking(false));
      }}
    >
      {checking ? 'Checking…' : 'Try again'}
    </button>
  );
}

function StreamForm({
  channel,
  kind,
  params,
}: {
  channel: LiveChannel;
  kind: StreamKind;
  params: ChannelStreamParams | null;
}) {
  const title = `${kind === 'main' ? 'Main' : 'Sub'} stream encoding`;

  if (!params) {
    return (
      <div className="editor-panel">
        <h2>{title}</h2>
        <p className="muted small">Stream settings are not available from the device.</p>
        <div className="editor-row">
          <StreamRetryButton />
        </div>
      </div>
    );
  }

  return (
    <StreamFormFields
      key={`${channel.id}/${kind}/${params.width}x${params.height}/${params.bitrateKbps}/${params.frameRate}`}
      channel={channel}
      kind={kind}
      params={params}
      title={title}
    />
  );
}

function StreamFormFields({
  channel,
  kind,
  params,
  title,
}: {
  channel: LiveChannel;
  kind: StreamKind;
  params: ChannelStreamParams;
  title: string;
}) {
  const [width, setWidth] = useState<number | null>(params.width);
  const [height, setHeight] = useState<number | null>(params.height);
  const [bitrateKbps, setBitrate] = useState<number | null>(params.bitrateKbps);
  const [frameRate, setFrameRate] = useState<number | null>(params.frameRate);
  const resolutionKnown = isKnownValue(params.width) && isKnownValue(params.height);
  const bitrateKnown = isKnownValue(params.bitrateKbps);
  const frameRateKnown = isKnownValue(params.frameRate);
  const complete = resolutionKnown && bitrateKnown && frameRateKnown;
  const write = useStreamWrite(channel.id, kind);
  useRollbackOnError(
    () => {
      setWidth(params.width);
      setHeight(params.height);
      setBitrate(params.bitrateKbps);
      setFrameRate(params.frameRate);
    },
    write.isError,
    write.submittedAt,
  );

  return (
    <form
      className="editor-panel"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          !complete ||
          !isKnownValue(width) ||
          !isKnownValue(height) ||
          !isKnownValue(bitrateKbps) ||
          !isKnownValue(frameRate)
        ) {
          return;
        }
        write.mutate({ width, height, bitrateKbps, frameRate });
      }}
    >
      <h2>{title}</h2>
      <p className="muted small">
        Only resolution, bitrate, and frame rate change; codec and every other field in the encoding
        profile are preserved. Changing the main stream can interrupt live viewers.
      </p>
      <div className="editor-row">
        {resolutionKnown ? (
          <label className="field inline-field">
            <span>Resolution</span>
            <select
              value={`${width}x${height}`}
              onChange={(event) => {
                const [nextWidth, nextHeight] = event.target.value.split('x').map(Number);
                setWidth(nextWidth ?? width);
                setHeight(nextHeight ?? height);
              }}
            >
              {ALLOWED_RESOLUTIONS.map((entry) => (
                <option key={entry.label} value={`${entry.width}x${entry.height}`}>
                  {entry.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div className="field inline-field">
            <span>Resolution</span>
            <span>Not reported</span>
          </div>
        )}
        {bitrateKnown ? (
          <label className="field inline-field">
            <span>Bitrate (kbps)</span>
            <input
              type="number"
              min={32}
              max={8192}
              value={bitrateKbps ?? ''}
              onChange={(event) => setBitrate(Number(event.target.value))}
            />
          </label>
        ) : (
          <div className="field inline-field">
            <span>Bitrate (kbps)</span>
            <span>Not reported</span>
          </div>
        )}
        {frameRateKnown ? (
          <label className="field inline-field">
            <span>Frame rate (fps)</span>
            <input
              type="number"
              min={1}
              max={25}
              value={frameRate ?? ''}
              onChange={(event) => setFrameRate(Number(event.target.value))}
            />
          </label>
        ) : (
          <div className="field inline-field">
            <span>Frame rate (fps)</span>
            <span>Not reported</span>
          </div>
        )}
      </div>
      <div className="editor-row">
        <button className="button primary" type="submit" disabled={write.isPending || !complete}>
          {write.isPending ? 'Saving…' : 'Save stream'}
        </button>
        {!complete ? <StreamRetryButton /> : null}
        {write.isError ? (
          <span className="form-error" role="alert">
            {errorText(write.error)}
          </span>
        ) : write.isSuccess ? (
          <span className="form-status">Stream saved and verified.</span>
        ) : null}
      </div>
    </form>
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'The write failed.';
}
