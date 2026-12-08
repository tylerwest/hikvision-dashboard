'use client';

import { useState } from 'react';
import { RegionEditor } from '@/components/editors/region-editor';
import { useEditorDraft, useRollbackOnError } from '@/hooks/use-editor';
import { useEditorDocument, useSaveEditor } from '@/hooks/use-writes';
import {
  normalizePoints,
  scalePoints,
  type LineDirection,
  type LineEditorDocument,
  type Point,
} from '@/lib/write/editors';
import { EditorStatus, EditorToolbar } from './editor-toolbar';

const DIRECTIONS: Array<{ value: LineDirection; label: string }> = [
  { value: 'any', label: 'Any direction' },
  { value: 'left-right', label: 'Left → right' },
  { value: 'right-left', label: 'Right → left' },
];

export function LineRuleEditor({ channel }: { channel: number }) {
  const document = useEditorDocument(channel, 'line');
  const draft = useEditorDraft<LineEditorDocument>(document.data, document.data?.hash);
  const save = useSaveEditor(channel, 'line');
  const [selected, setSelected] = useState(0);
  useRollbackOnError(draft.reset, save.isError, save.submittedAt);

  if (document.isPending) return <p className="muted">Loading line rule…</p>;
  if (document.isError) {
    return (
      <p className="form-error" role="alert">
        The line rule could not be read from the device.
      </p>
    );
  }
  const present = draft.value;
  if (!present) return null;

  const activeIndex =
    present.items.length === 0 ? -1 : Math.min(selected, present.items.length - 1);
  const active = activeIndex >= 0 ? present.items[activeIndex] : undefined;
  const valid = present.items.length > 0 && present.items.every((item) => item.points.length === 2);

  const updatePoints = (points: Point[]) => {
    if (!active) return;
    const items = present.items.map((item, index) =>
      index === activeIndex ? { ...item, points: scalePoints(points, present.scale) } : item,
    );
    draft.set({ ...present, items });
  };

  const updateActive = (patch: Partial<NonNullable<typeof active>>) => {
    if (!active) return;
    const items = present.items.map((item, index) =>
      index === activeIndex ? { ...item, ...patch } : item,
    );
    draft.set({ ...present, items });
  };

  const addItem = () => {
    const nextId = Math.min(4, Math.max(0, ...present.items.map((item) => item.id)) + 1);
    draft.set({
      ...present,
      items: [
        ...present.items,
        {
          id: nextId,
          enabled: false,
          sensitivityLevel: 50,
          direction: 'any' as LineDirection,
          points: [],
        },
      ],
    });
    setSelected(present.items.length);
  };

  return (
    <div className="editor-panel">
      <div className="editor-heading">
        <div>
          <h2>Line crossing detection</h2>
          <p className="muted small">
            Draw a line and choose the crossing direction. Coordinates use the device’s{' '}
            {present.scale.width} × {present.scale.height} frame.
          </p>
        </div>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={present.enabled}
            onChange={(event) => draft.set({ ...present, enabled: event.target.checked })}
          />
          <span>Line detection enabled</span>
        </label>
      </div>

      {present.items.length > 0 ? (
        <div className="region-tabs" role="tablist" aria-label="Line items">
          {present.items.map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={index === activeIndex}
              className={`button subtle${index === activeIndex ? ' region-tab-active' : ''}`}
              onClick={() => setSelected(index)}
            >
              Line {item.id}
            </button>
          ))}
        </div>
      ) : null}

      {active ? (
        <>
          <RegionEditor
            imageUrl={`/api/channels/${channel}/snapshot`}
            mode="line"
            points={normalizePoints(active.points, present.scale)}
            onChange={updatePoints}
            onEscape={draft.reset}
            maxPoints={2}
            label={`Line item ${active.id}`}
            hint="Click twice to set the line endpoints. Drag an endpoint to adjust it."
          />
          <div className="editor-row">
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={active.enabled}
                onChange={(event) => updateActive({ enabled: event.target.checked })}
              />
              <span>Rule enabled</span>
            </label>
            <label className="field inline-field">
              <span>Direction</span>
              <select
                value={active.direction}
                onChange={(event) =>
                  updateActive({ direction: event.target.value as LineDirection })
                }
              >
                {DIRECTIONS.map((direction) => (
                  <option key={direction.value} value={direction.value}>
                    {direction.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field inline-field">
              <span>Sensitivity</span>
              <input
                type="range"
                min={1}
                max={100}
                value={active.sensitivityLevel}
                onChange={(event) => updateActive({ sensitivityLevel: Number(event.target.value) })}
              />
              <output>{active.sensitivityLevel}</output>
            </label>
          </div>
        </>
      ) : (
        <p className="muted">No line items yet. Add one, then click twice on the snapshot.</p>
      )}

      <div className="editor-row">
        <button
          className="button subtle"
          type="button"
          onClick={addItem}
          disabled={present.items.length >= 4}
        >
          Add line
        </button>
        <button
          className="button subtle"
          type="button"
          onClick={() => {
            if (!active) return;
            draft.set({
              ...present,
              items: present.items.filter((_, index) => index !== activeIndex),
            });
            setSelected(Math.max(0, activeIndex - 1));
          }}
          disabled={!active}
        >
          Remove line
        </button>
        {!valid ? <span className="muted small">Each line needs exactly two points.</span> : null}
      </div>

      <EditorToolbar
        canUndo={draft.canUndo}
        canRedo={draft.canRedo}
        canSave={draft.dirty && valid && !save.isPending}
        saving={save.isPending}
        dirty={draft.dirty}
        onUndo={draft.undo}
        onRedo={draft.redo}
        onReset={draft.reset}
        onSave={() =>
          save.mutate({
            enabled: present.enabled,
            items: present.items,
            expectedHash: present.hash,
          })
        }
      />
      <EditorStatus
        error={save.error}
        message={save.isSuccess ? 'Line rule saved and verified.' : null}
      />
    </div>
  );
}
