'use client';

import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useEditorDraft, useRollbackOnError } from '@/hooks/use-editor';
import { useEditorDocument, useSaveEditor } from '@/hooks/use-writes';
import type { OsdEditorDocument, TextOverlay } from '@/lib/write/editors';
import { EditorStatus, EditorToolbar } from './editor-toolbar';

type OverlayTarget = { kind: 'text'; id: number } | { kind: 'channelName' } | { kind: 'dateTime' };

type DragState = OverlayTarget & { x: number; y: number };

export function OsdEditor({ channel }: { channel: number }) {
  const document = useEditorDocument(channel, 'osd');
  const draft = useEditorDraft<OsdEditorDocument>(document.data, document.data?.hash);
  const save = useSaveEditor(channel, 'osd');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [selection, setSelection] = useState<OverlayTarget>({ kind: 'text', id: 1 });
  const [drag, setDrag] = useState<DragState | null>(null);
  useRollbackOnError(draft.reset, save.isError, save.submittedAt);

  if (document.isPending) return <p className="muted">Loading OSD overlays…</p>;
  if (document.isError) {
    return (
      <p className="form-error" role="alert">
        The OSD overlays could not be read from the device.
      </p>
    );
  }
  const present = draft.value;
  if (!present) return null;

  const active =
    selection.kind === 'text'
      ? (present.textOverlays.find((overlay) => overlay.id === selection.id) ??
        present.textOverlays[0])
      : undefined;

  const isSelected = (target: OverlayTarget) =>
    target.kind === selection.kind && (target.kind !== 'text' || target.id === active?.id);

  const updateActive = (patch: Partial<TextOverlay>) => {
    if (!active) return;
    draft.set({
      ...present,
      textOverlays: present.textOverlays.map((overlay) =>
        overlay.id === active.id ? { ...overlay, ...patch } : overlay,
      ),
    });
  };

  const updateDateTime = (patch: Partial<OsdEditorDocument['dateTime']>) => {
    draft.set({ ...present, dateTime: { ...present.dateTime, ...patch } });
  };

  const updateChannelName = (patch: Partial<OsdEditorDocument['channelName']>) => {
    draft.set({ ...present, channelName: { ...present.channelName, ...patch } });
  };

  const positionFromEvent = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const x = Math.min(
      present.scale.width,
      Math.max(0, ((event.clientX - rect.left) / rect.width) * present.scale.width),
    );
    const y = Math.min(
      present.scale.height,
      Math.max(0, ((event.clientY - rect.top) / rect.height) * present.scale.height),
    );
    return { x: Math.round(x), y: Math.round(y) };
  };

  const positionOf = (target: OverlayTarget) => {
    if (target.kind === 'text') {
      const overlay = present.textOverlays.find((item) => item.id === target.id);
      return overlay ? { x: overlay.positionX, y: overlay.positionY } : null;
    }
    return target.kind === 'channelName' ? present.channelName : present.dateTime;
  };

  const startDrag = (target: OverlayTarget) => (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const position = positionOf(target);
    if (!position) return;
    setSelection(target);
    setDrag({ ...target, ...position } as DragState);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const select = (target: OverlayTarget) => setSelection(target);

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const position = positionFromEvent(event);
    if (!position) return;
    setDrag({ ...drag, ...position } as DragState);
  };

  const endDrag = () => {
    if (!drag) return;
    if (drag.kind === 'text') {
      const overlay = present.textOverlays.find((item) => item.id === drag.id);
      if (overlay && (overlay.positionX !== drag.x || overlay.positionY !== drag.y)) {
        draft.set({
          ...present,
          textOverlays: present.textOverlays.map((item) =>
            item.id === drag.id ? { ...item, positionX: drag.x, positionY: drag.y } : item,
          ),
        });
      }
    } else if (drag.kind === 'channelName') {
      if (present.channelName.x !== drag.x || present.channelName.y !== drag.y) {
        draft.set({
          ...present,
          channelName: { ...present.channelName, x: drag.x, y: drag.y },
        });
      }
    } else if (present.dateTime.x !== drag.x || present.dateTime.y !== drag.y) {
      draft.set({ ...present, dateTime: { ...present.dateTime, x: drag.x, y: drag.y } });
    }
    setDrag(null);
  };

  const overlayPosition = (overlay: TextOverlay) =>
    drag?.kind === 'text' && drag.id === overlay.id
      ? { x: drag.x, y: drag.y }
      : { x: overlay.positionX, y: overlay.positionY };

  const dateTimePosition =
    drag?.kind === 'dateTime'
      ? { x: drag.x, y: drag.y }
      : { x: present.dateTime.x, y: present.dateTime.y };

  const channelPosition =
    drag?.kind === 'channelName'
      ? { x: drag.x, y: drag.y }
      : { x: present.channelName.x, y: present.channelName.y };

  return (
    <div className="editor-panel">
      <div className="editor-heading">
        <div>
          <h2>OSD overlays</h2>
          <p className="muted small">
            Click an overlay or select it below to edit its visibility and position. Coordinates use
            the device's {present.scale.width} × {present.scale.height} frame.
          </p>
        </div>
      </div>

      <div
        ref={containerRef}
        className="osd-stage"
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <img className="osd-background" src={`/api/channels/${channel}/snapshot`} alt="" />
        <div
          role="button"
          tabIndex={0}
          className={`osd-box osd-box-system${
            isSelected({ kind: 'dateTime' }) ? ' osd-box-selected' : ''
          }${present.dateTime.enabled ? '' : ' osd-box-disabled'}`}
          style={{
            left: `${(dateTimePosition.x / present.scale.width) * 100}%`,
            top: `${(dateTimePosition.y / present.scale.height) * 100}%`,
          }}
          onPointerDown={startDrag({ kind: 'dateTime' })}
          onClick={() => select({ kind: 'dateTime' })}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') select({ kind: 'dateTime' });
          }}
          aria-label="Date and time overlay"
          aria-pressed={isSelected({ kind: 'dateTime' })}
        >
          Date &amp; time
        </div>
        <div
          role="button"
          tabIndex={0}
          className={`osd-box osd-box-system${
            isSelected({ kind: 'channelName' }) ? ' osd-box-selected' : ''
          }${present.channelName.enabled ? '' : ' osd-box-disabled'}`}
          style={{
            left: `${(channelPosition.x / present.scale.width) * 100}%`,
            top: `${(channelPosition.y / present.scale.height) * 100}%`,
          }}
          onPointerDown={startDrag({ kind: 'channelName' })}
          onClick={() => select({ kind: 'channelName' })}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') select({ kind: 'channelName' });
          }}
          aria-label="Channel name overlay"
          aria-pressed={isSelected({ kind: 'channelName' })}
        >
          Channel name
        </div>
        {present.textOverlays.map((overlay) => {
          const position = overlayPosition(overlay);
          const target: OverlayTarget = { kind: 'text', id: overlay.id };
          return (
            <div
              key={overlay.id}
              role="button"
              tabIndex={0}
              className={`osd-box${isSelected(target) ? ' osd-box-selected' : ''}${
                overlay.enabled ? '' : ' osd-box-disabled'
              }`}
              style={{
                left: `${(position.x / present.scale.width) * 100}%`,
                top: `${(position.y / present.scale.height) * 100}%`,
              }}
              onPointerDown={startDrag(target)}
              onClick={() => select(target)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') select(target);
              }}
              aria-label={`Text overlay ${overlay.id}`}
              aria-pressed={isSelected(target)}
            >
              {overlay.text || `Text ${overlay.id}`}
            </div>
          );
        })}
      </div>

      <ul className="osd-list" aria-label="Overlays">
        <li>
          <button
            type="button"
            className={`osd-list-row${
              isSelected({ kind: 'dateTime' }) ? ' osd-list-row-selected' : ''
            }`}
            aria-pressed={isSelected({ kind: 'dateTime' })}
            onClick={() => select({ kind: 'dateTime' })}
          >
            <span className="osd-list-name">Date &amp; time</span>
            <span className="osd-list-text">Device clock</span>
            <span
              className={`osd-list-state${present.dateTime.enabled ? ' osd-list-state-on' : ''}`}
            >
              {present.dateTime.enabled ? 'Enabled' : 'Disabled'}
            </span>
          </button>
        </li>
        <li>
          <button
            type="button"
            className={`osd-list-row${
              isSelected({ kind: 'channelName' }) ? ' osd-list-row-selected' : ''
            }`}
            aria-pressed={isSelected({ kind: 'channelName' })}
            onClick={() => select({ kind: 'channelName' })}
          >
            <span className="osd-list-name">Channel name</span>
            <span className="osd-list-text">Channel name</span>
            <span
              className={`osd-list-state${present.channelName.enabled ? ' osd-list-state-on' : ''}`}
            >
              {present.channelName.enabled ? 'Enabled' : 'Disabled'}
            </span>
          </button>
        </li>
        {present.textOverlays.map((overlay) => {
          const target: OverlayTarget = { kind: 'text', id: overlay.id };
          return (
            <li key={overlay.id}>
              <button
                type="button"
                className={`osd-list-row${isSelected(target) ? ' osd-list-row-selected' : ''}`}
                aria-pressed={isSelected(target)}
                onClick={() => select(target)}
              >
                <span className="osd-list-name">Text {overlay.id}</span>
                <span className="osd-list-text">{overlay.text || 'Empty'}</span>
                <span className={`osd-list-state${overlay.enabled ? ' osd-list-state-on' : ''}`}>
                  {overlay.enabled ? 'Enabled' : 'Disabled'}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {present.textOverlays.length === 0 ? (
        <p className="muted small">No custom text boxes are available from the device.</p>
      ) : null}

      {selection.kind === 'dateTime' ? (
        <div className="osd-controls">
          <h3>Editing date &amp; time</h3>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={present.dateTime.enabled}
              onChange={(event) => updateDateTime({ enabled: event.target.checked })}
            />
            <span>Show date &amp; time overlay</span>
          </label>
          <p className="muted small">Text is set by the device clock.</p>
          <div className="editor-row">
            <label className="field inline-field">
              <span>X</span>
              <input
                type="number"
                min={0}
                max={present.scale.width}
                value={present.dateTime.x}
                onChange={(event) => updateDateTime({ x: Number(event.target.value) })}
              />
            </label>
            <label className="field inline-field">
              <span>Y</span>
              <input
                type="number"
                min={0}
                max={present.scale.height}
                value={present.dateTime.y}
                onChange={(event) => updateDateTime({ y: Number(event.target.value) })}
              />
            </label>
          </div>
        </div>
      ) : null}

      {selection.kind === 'channelName' ? (
        <div className="osd-controls">
          <h3>Editing channel name</h3>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={present.channelName.enabled}
              onChange={(event) => updateChannelName({ enabled: event.target.checked })}
            />
            <span>Show channel name overlay</span>
          </label>
          <p className="muted small">Text uses the channel name.</p>
          <div className="editor-row">
            <label className="field inline-field">
              <span>X</span>
              <input
                type="number"
                min={0}
                max={present.scale.width}
                value={present.channelName.x}
                onChange={(event) => updateChannelName({ x: Number(event.target.value) })}
              />
            </label>
            <label className="field inline-field">
              <span>Y</span>
              <input
                type="number"
                min={0}
                max={present.scale.height}
                value={present.channelName.y}
                onChange={(event) => updateChannelName({ y: Number(event.target.value) })}
              />
            </label>
          </div>
        </div>
      ) : null}

      {active ? (
        <div className="osd-controls">
          <h3>Editing Text {active.id}</h3>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={active.enabled}
              onChange={(event) => updateActive({ enabled: event.target.checked })}
            />
            <span>Show this text overlay</span>
          </label>
          <label className="field">
            <span>Text</span>
            <input
              type="text"
              maxLength={44}
              value={active.text}
              onChange={(event) => updateActive({ text: event.target.value })}
            />
          </label>
          <div className="editor-row">
            <label className="field inline-field">
              <span>X</span>
              <input
                type="number"
                min={0}
                max={present.scale.width}
                value={active.positionX}
                onChange={(event) => updateActive({ positionX: Number(event.target.value) })}
              />
            </label>
            <label className="field inline-field">
              <span>Y</span>
              <input
                type="number"
                min={0}
                max={present.scale.height}
                value={active.positionY}
                onChange={(event) => updateActive({ positionY: Number(event.target.value) })}
              />
            </label>
          </div>
        </div>
      ) : null}

      <EditorToolbar
        canUndo={draft.canUndo}
        canRedo={draft.canRedo}
        canSave={draft.dirty && !save.isPending}
        saving={save.isPending}
        dirty={draft.dirty}
        onUndo={draft.undo}
        onRedo={draft.redo}
        onReset={draft.reset}
        onSave={() => {
          const dateTime = withRowPosition(present.dateTime);
          const channelName = withRowPosition(present.channelName);
          draft.replace({ ...present, dateTime, channelName });
          save.mutate({
            textOverlays: present.textOverlays,
            dateTime,
            channelName,
            expectedHash: present.hash,
          });
        }}
      />
      <EditorStatus
        error={save.error}
        message={save.isSuccess ? 'OSD overlays saved and verified.' : null}
      />
    </div>
  );
}

/** The device stores system overlays on 32-pixel text rows. */
function withRowPosition<T extends { x: number; y: number }>(overlay: T): T {
  return { ...overlay, y: Math.floor(overlay.y / 32) * 32 };
}
