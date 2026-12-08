'use client';

import { useState } from 'react';
import { useTimezoneWrite } from '@/hooks/use-writes';
import { canonicalTimezone, type SystemTime, type TimezonePreset } from '@/lib/system';

/**
 * Saves the firmware timezone token. The API writes the full device time
 * document and verifies the read-back zone and local-time offset.
 */
export function TimezonePanel({
  time,
  presets,
}: {
  time?: SystemTime;
  presets: TimezonePreset[] | undefined;
}) {
  const current = time?.timeZone ?? '';
  const options = presets ?? [];
  const currentMatches = options.filter(
    (preset) => canonicalTimezone(preset.token) === canonicalTimezone(current),
  );
  // A POSIX token can describe several IANA zones. Only claim a zone when the
  // device value identifies exactly one of them.
  const currentPreset = currentMatches.length === 1 ? currentMatches[0] : undefined;
  const [value, setValue] = useState('');
  const save = useTimezoneWrite();
  const selectedPreset = options.find((preset) => preset.id === value);
  const selected = selectedPreset?.token ?? currentPreset?.token ?? current;
  const dirty = Boolean(selected) && canonicalTimezone(selected) !== canonicalTimezone(current);
  const groups = new Map<string, TimezonePreset[]>();
  for (const preset of options) {
    const group = preset.group || 'Other';
    groups.set(group, [...(groups.get(group) ?? []), preset]);
  }

  return (
    <form
      className="editor-panel"
      onSubmit={(event) => {
        event.preventDefault();
        if (dirty) save.mutate(selected);
      }}
    >
      <div className="panel-heading">
        <div>
          <h2>Time zone</h2>
          <p className="muted small">
            Device reports <code>{current || 'unknown'}</code>.
          </p>
        </div>
      </div>

      <div className="editor-row">
        <label className="field inline-field">
          <span>Time zone</span>
          <select
            value={value || currentPreset?.id || current}
            onChange={(event) => setValue(event.target.value)}
          >
            {!currentPreset && current ? (
              <option value={current}>{`Current (${current})`}</option>
            ) : null}
            {[...groups].map(([group, items]) => (
              <optgroup key={group} label={group}>
                {items.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <button className="button primary" type="submit" disabled={!dirty || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save time zone'}
        </button>
      </div>

      {save.isError ? (
        <p className="form-error" role="alert">
          {save.error instanceof Error ? save.error.message : 'The time zone was not saved.'}
        </p>
      ) : save.isSuccess ? (
        save.data.clockOk === false ? (
          <p className="form-warning" role="alert">
            Time zone saved, but the device clock did not move with it. Check the device time above
            and correct the clock before relying on recording times.
          </p>
        ) : (
          <p className="form-status" role="status">
            Time zone saved and verified.
          </p>
        )
      ) : null}
    </form>
  );
}
