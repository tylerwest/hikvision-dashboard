'use client';

import { useState } from 'react';
import { useRollbackOnError } from '@/hooks/use-editor';
import { useChannelNameWrite, useStreamWrite } from '@/hooks/use-writes';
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

function StreamForm({
  channel,
  kind,
  params,
}: {
  channel: LiveChannel;
  kind: StreamKind;
  params: ChannelStreamParams | null;
}) {
  const [width, setWidth] = useState(params?.width ?? 1920);
  const [height, setHeight] = useState(params?.height ?? 1080);
  const [bitrateKbps, setBitrate] = useState(params?.bitrateKbps ?? 4096);
  const [frameRate, setFrameRate] = useState(params?.frameRate || 25);
  const write = useStreamWrite(channel.id, kind);
  useRollbackOnError(
    () => {
      setWidth(params?.width ?? 1920);
      setHeight(params?.height ?? 1080);
      setBitrate(params?.bitrateKbps ?? 4096);
      setFrameRate(params?.frameRate || 25);
    },
    write.isError,
    write.submittedAt,
  );

  return (
    <form
      className="editor-panel"
      onSubmit={(event) => {
        event.preventDefault();
        write.mutate({ width, height, bitrateKbps, frameRate });
      }}
    >
      <h2>{kind === 'main' ? 'Main' : 'Sub'} stream encoding</h2>
      <p className="muted small">
        Only resolution, bitrate, and frame rate change; codec and every other field in the encoding
        profile are preserved. Changing the main stream can interrupt live viewers.
      </p>
      <div className="editor-row">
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
        <label className="field inline-field">
          <span>Bitrate (kbps)</span>
          <input
            type="number"
            min={32}
            max={8192}
            value={bitrateKbps}
            onChange={(event) => setBitrate(Number(event.target.value))}
          />
        </label>
        <label className="field inline-field">
          <span>Frame rate (fps)</span>
          <input
            type="number"
            min={1}
            max={25}
            value={frameRate}
            onChange={(event) => setFrameRate(Number(event.target.value))}
          />
        </label>
      </div>
      <div className="editor-row">
        <button className="button primary" type="submit" disabled={write.isPending}>
          {write.isPending ? 'Saving…' : 'Save stream'}
        </button>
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
