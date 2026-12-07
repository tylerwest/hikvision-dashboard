'use client';

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useEditorDraft, useRollbackOnError } from '@/hooks/use-editor';
import { useEditorDocument, useSaveEditor } from '@/hooks/use-writes';
import {
  cellFromGrid,
  fullGridMap,
  setGridCell,
  type MotionEditorDocument,
} from '@/lib/write/editors';
import { EditorStatus, EditorToolbar } from './editor-toolbar';

export function MotionGridEditor({ channel }: { channel: number }) {
  const document = useEditorDocument(channel, 'motion');
  const draft = useEditorDraft<MotionEditorDocument>(document.data, document.data?.hash);
  const save = useSaveEditor(channel, 'motion');
  const presentRef = useRef(draft.value);
  const stroke = useRef(false);
  const paintValue = useRef(false);
  const [painting, setPainting] = useState(false);
  useRollbackOnError(draft.reset, save.isError, save.submittedAt);

  presentRef.current = draft.value;

  useEffect(() => {
    const endStroke = () => {
      if (!stroke.current) return;
      stroke.current = false;
      setPainting(false);
    };
    window.addEventListener('pointerup', endStroke);
    window.addEventListener('pointercancel', endStroke);
    window.addEventListener('blur', endStroke);
    return () => {
      window.removeEventListener('pointerup', endStroke);
      window.removeEventListener('pointercancel', endStroke);
      window.removeEventListener('blur', endStroke);
    };
  }, []);

  if (document.isPending) return <p className="muted">Loading motion grid…</p>;
  if (document.isError) {
    return (
      <p className="form-error" role="alert">
        The motion grid could not be read from the device.
      </p>
    );
  }
  const present = draft.value;
  if (!present) return null;

  const cells = present.rows * present.columns;

  const commit = (next: MotionEditorDocument, transient = false) => {
    presentRef.current = next;
    if (transient) draft.setTransient(next);
    else draft.set(next);
  };

  const applyCell = (index: number, enabled: boolean, transient: boolean) => {
    const current = presentRef.current;
    if (!current) return;
    commit(
      {
        ...current,
        gridMap: setGridCell(current.gridMap, current.rows, current.columns, index, enabled),
      },
      transient,
    );
  };

  const toggle = (index: number) => {
    const current = presentRef.current;
    if (!current) return;
    applyCell(index, !cellFromGrid(current.gridMap, current.rows, current.columns, index), false);
  };

  const startStroke = (index: number) => (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const current = presentRef.current;
    if (!current) return;
    paintValue.current = !cellFromGrid(current.gridMap, current.rows, current.columns, index);
    stroke.current = true;
    setPainting(true);
    applyCell(index, paintValue.current, false);
  };

  const continueStroke = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!stroke.current) return;
    const target = window.document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('[data-motion-cell]');
    if (!target) return;
    const index = Number(target.dataset.motionCell);
    if (!Number.isInteger(index) || index < 0 || index >= cells) return;
    const current = presentRef.current;
    if (!current) return;
    if (
      cellFromGrid(current.gridMap, current.rows, current.columns, index) === paintValue.current
    ) {
      return;
    }
    applyCell(index, paintValue.current, true);
  };

  return (
    <div className="editor-panel">
      <div className="editor-heading">
        <div>
          <h2>Motion detection grid</h2>
          <p className="muted small">
            {present.rows} × {present.columns} cells from the device, overlaid on the channel
            snapshot. Click or drag to enable or disable motion sensitivity. Save is applied to the
            full device document.
          </p>
        </div>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={present.enabled}
            onChange={(event) => draft.set({ ...present, enabled: event.target.checked })}
          />
          <span>Motion detection enabled</span>
        </label>
      </div>

      <div className="motion-stage">
        <img className="motion-background" src={`/api/channels/${channel}/snapshot`} alt="" />
        <div
          className={`motion-grid${painting ? ' motion-grid-painting' : ''}`}
          style={{
            gridTemplateColumns: `repeat(${present.columns}, 1fr)`,
            gridTemplateRows: `repeat(${present.rows}, 1fr)`,
          }}
          role="group"
          aria-label="Motion detection grid"
          onPointerMove={continueStroke}
        >
          {Array.from({ length: cells }, (_, index) => {
            const active = cellFromGrid(present.gridMap, present.rows, present.columns, index);
            return (
              <button
                key={index}
                type="button"
                data-motion-cell={index}
                className={`motion-cell${active ? ' motion-cell-active' : ''}`}
                aria-pressed={active}
                aria-label={`Cell ${index + 1}${active ? ', motion enabled' : ''}`}
                onPointerDown={startStroke(index)}
                onClick={(event) => {
                  // Pointer presses paint on pointerdown; only keyboard and
                  // assistive-technology activation reaches this click path.
                  if (event.detail === 0) toggle(index);
                }}
              />
            );
          })}
        </div>
      </div>

      <div className="editor-row">
        <button
          className="button subtle"
          type="button"
          onClick={() => {
            const current = presentRef.current;
            if (!current) return;
            commit({
              ...current,
              gridMap: fullGridMap(current.rows, current.columns, true),
            });
          }}
        >
          Select all
        </button>
        <button
          className="button subtle"
          type="button"
          onClick={() => {
            const current = presentRef.current;
            if (!current) return;
            commit({
              ...current,
              gridMap: fullGridMap(current.rows, current.columns, false),
            });
          }}
        >
          Clear all
        </button>
        <label className="field inline-field">
          <span>Sensitivity</span>
          <input
            type="range"
            min={0}
            max={6}
            step={1}
            value={present.sensitivityLevel}
            onChange={(event) =>
              draft.set({ ...present, sensitivityLevel: Number(event.target.value) })
            }
          />
          <output>{present.sensitivityLevel}</output>
        </label>
      </div>

      <EditorToolbar
        canUndo={draft.canUndo}
        canRedo={draft.canRedo}
        canSave={draft.dirty && !save.isPending}
        saving={save.isPending}
        dirty={draft.dirty}
        onUndo={draft.undo}
        onRedo={draft.redo}
        onReset={draft.reset}
        onSave={() =>
          save.mutate({
            enabled: present.enabled,
            sensitivityLevel: present.sensitivityLevel,
            gridMap: present.gridMap,
            expectedHash: present.hash,
          })
        }
      />
      <EditorStatus
        error={save.error}
        message={save.isSuccess ? 'Motion grid saved and verified.' : null}
      />
    </div>
  );
}
