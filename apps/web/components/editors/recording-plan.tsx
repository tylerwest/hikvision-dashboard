'use client';

import { useEditorDraft, useRollbackOnError } from '@/hooks/use-editor';
import { useRecordingPlanQuery, useSaveRecordingPlan } from '@/hooks/use-writes';
import type { RecordingPlan, WeekDayPlan } from '@/lib/write/plans';
import { EditorStatus, EditorToolbar } from './editor-toolbar';

/**
 * Seven-day recording plan editor. The API preserves every ScheduleAction
 * field that is not edited here (GUID, DST flag, description, unknown fields)
 * and verifies all seven days on the read-back.
 */
export function RecordingPlanEditor({ channel }: { channel: number }) {
  const plan = useRecordingPlanQuery(channel);
  const draft = useEditorDraft<RecordingPlan>(plan.data, plan.data?.hash);
  const save = useSaveRecordingPlan(channel);
  useRollbackOnError(draft.reset, save.isError, save.submittedAt);

  if (plan.isPending) return <p className="muted">Loading recording plan…</p>;
  if (plan.isError) {
    return (
      <p className="form-error" role="alert">
        The recording plan could not be read from the device.
      </p>
    );
  }
  const present = draft.value;
  if (!present) return null;

  const valid =
    present.days.length === 7 &&
    present.days.every((day) => day.startTime && day.endTime) &&
    present.days.some((day) => day.record || day.log || day.saveImg);

  const updateDay = (index: number, patch: Partial<WeekDayPlan>) => {
    draft.set({
      ...present,
      days: present.days.map((day, dayIndex) => (dayIndex === index ? { ...day, ...patch } : day)),
    });
  };

  return (
    <div className="editor-panel">
      <div className="editor-heading">
        <div>
          <h2>Recording plan</h2>
          <p className="muted small">
            All seven days are written together. Times use 24-hour HH:MM:SS; an end time at or
            before the start time rolls into the next day. Existing schedule fields are preserved.
          </p>
        </div>
        <span className="pill">Channel {channel}</span>
      </div>

      <div className="table-wrap">
        <table className="data-table recording-plan-table">
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Start</th>
              <th scope="col">End</th>
              <th scope="col">Record</th>
              <th scope="col">Log</th>
              <th scope="col">Save image</th>
              <th scope="col">Mode</th>
            </tr>
          </thead>
          <tbody>
            {present.days.map((day, index) => (
              <tr key={day.day}>
                <th scope="row">{day.day}</th>
                <td>
                  <input
                    aria-label={`${day.day} start time`}
                    type="time"
                    step={1}
                    value={day.startTime}
                    onChange={(event) => updateDay(index, { startTime: event.target.value })}
                  />
                </td>
                <td>
                  <input
                    aria-label={`${day.day} end time`}
                    type="time"
                    step={1}
                    value={day.endTime}
                    onChange={(event) => updateDay(index, { endTime: event.target.value })}
                  />
                </td>
                <td>
                  <input
                    aria-label={`${day.day} record`}
                    type="checkbox"
                    checked={day.record}
                    onChange={(event) => updateDay(index, { record: event.target.checked })}
                  />
                </td>
                <td>
                  <input
                    aria-label={`${day.day} log`}
                    type="checkbox"
                    checked={day.log}
                    onChange={(event) => updateDay(index, { log: event.target.checked })}
                  />
                </td>
                <td>
                  <input
                    aria-label={`${day.day} save image`}
                    type="checkbox"
                    checked={day.saveImg}
                    onChange={(event) => updateDay(index, { saveImg: event.target.checked })}
                  />
                </td>
                <td>
                  <input
                    aria-label={`${day.day} recording mode`}
                    className="mode-input"
                    type="text"
                    maxLength={16}
                    value={day.recordingMode}
                    onChange={(event) => updateDay(index, { recordingMode: event.target.value })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {!valid ? (
        <p className="muted small">
          Every day needs a start and end time, and at least one action must be enabled.
        </p>
      ) : null}

      <EditorToolbar
        canUndo={draft.canUndo}
        canRedo={draft.canRedo}
        canSave={draft.dirty && valid && !save.isPending}
        saving={save.isPending}
        dirty={draft.dirty}
        onUndo={draft.undo}
        onRedo={draft.redo}
        onReset={draft.reset}
        onSave={() => save.mutate({ days: present.days, expectedHash: present.hash })}
        saveLabel="Save plan"
      />
      <EditorStatus
        error={save.error}
        message={save.isSuccess ? 'Recording plan saved and verified.' : null}
      />
    </div>
  );
}
