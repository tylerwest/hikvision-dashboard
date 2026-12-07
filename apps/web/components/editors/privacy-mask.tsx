'use client';

import { useState } from 'react';
import { RegionEditor } from '@/components/editors/region-editor';
import { useEditorDraft, useRollbackOnError } from '@/hooks/use-editor';
import { useEditorDocument, useSaveEditor } from '@/hooks/use-writes';
import {
  normalizePoints,
  scalePoints,
  type Point,
  type PrivacyEditorDocument,
} from '@/lib/write/editors';
import { EditorStatus, EditorToolbar } from './editor-toolbar';

export function PrivacyMaskEditor({ channel }: { channel: number }) {
  const document = useEditorDocument(channel, 'privacy');
  const draft = useEditorDraft<PrivacyEditorDocument>(document.data, document.data?.hash);
  const save = useSaveEditor(channel, 'privacy');
  const [selected, setSelected] = useState(0);
  useRollbackOnError(draft.reset, save.isError, save.submittedAt);

  if (document.isPending) return <p className="muted">Loading privacy mask…</p>;
  if (document.isError) {
    return (
      <p className="form-error" role="alert">
        The privacy mask could not be read from the device.
      </p>
    );
  }
  const present = draft.value;
  if (!present) return null;

  const activeIndex =
    present.regions.length === 0 ? -1 : Math.min(selected, present.regions.length - 1);
  const active = activeIndex >= 0 ? present.regions[activeIndex] : undefined;
  const valid =
    present.regions.length > 0 && present.regions.every((region) => region.points.length >= 3);

  const updateActivePoints = (points: Point[]) => {
    if (!active) return;
    const regions = present.regions.map((region, index) =>
      index === activeIndex ? { ...region, points: scalePoints(points, present.scale) } : region,
    );
    draft.set({ ...present, regions });
  };

  const addRegion = () => {
    const nextId = Math.min(8, Math.max(0, ...present.regions.map((region) => region.id)) + 1);
    draft.set({ ...present, regions: [...present.regions, { id: nextId, points: [] }] });
    setSelected(present.regions.length);
  };

  const removeRegion = () => {
    if (!active) return;
    draft.set({
      ...present,
      regions: present.regions.filter((_, index) => index !== activeIndex),
    });
    setSelected(Math.max(0, activeIndex - 1));
  };

  return (
    <div className="editor-panel">
      <div className="editor-heading">
        <div>
          <h2>Privacy mask</h2>
          <p className="muted small">
            Draw closed polygons over the areas that must be hidden. Coordinates use the device’s
            own {present.scale.width} × {present.scale.height} frame.
          </p>
        </div>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={present.enabled}
            onChange={(event) => draft.set({ ...present, enabled: event.target.checked })}
          />
          <span>Mask enabled</span>
        </label>
      </div>

      {present.regions.length > 0 ? (
        <div className="region-tabs" role="tablist" aria-label="Privacy mask regions">
          {present.regions.map((region, index) => (
            <button
              key={region.id}
              type="button"
              role="tab"
              aria-selected={index === activeIndex}
              className={`button subtle${index === activeIndex ? ' region-tab-active' : ''}`}
              onClick={() => setSelected(index)}
            >
              Region {region.id}
            </button>
          ))}
        </div>
      ) : null}

      {active ? (
        <RegionEditor
          imageUrl={`/api/channels/${channel}/snapshot`}
          mode="polygon"
          points={normalizePoints(active.points, present.scale)}
          onChange={updateActivePoints}
          onEscape={draft.reset}
          maxPoints={10}
          label={`Privacy mask region ${active.id}`}
          hint="Click to add polygon points (at least three). Drag a point to move it."
        />
      ) : (
        <p className="muted">No regions yet. Add one, then draw a polygon on the snapshot.</p>
      )}

      <div className="editor-row">
        <button
          className="button subtle"
          type="button"
          onClick={addRegion}
          disabled={present.regions.length >= 8}
        >
          Add region
        </button>
        <button className="button subtle" type="button" onClick={removeRegion} disabled={!active}>
          Remove region
        </button>
        {!valid ? (
          <span className="muted small">Each region needs at least three points.</span>
        ) : null}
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
            regions: present.regions,
            expectedHash: present.hash,
          })
        }
      />
      <EditorStatus
        error={save.error}
        message={save.isSuccess ? 'Privacy mask saved and verified.' : null}
      />
    </div>
  );
}
