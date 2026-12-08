'use client';

import { daysInMonth, firstWeekday, monthLabel, shiftMonth } from '@/lib/dates';

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

export interface PlaybackCalendarProps {
  year: number;
  month: number;
  recordingDays: number[];
  selectedDay: number | null;
  onSelectDay: (day: number) => void;
  onChangeMonth: (next: { year: number; month: number }) => void;
  loading?: boolean;
}

export function PlaybackCalendar({
  year,
  month,
  recordingDays,
  selectedDay,
  onSelectDay,
  onChangeMonth,
  loading = false,
}: PlaybackCalendarProps) {
  const total = daysInMonth(year, month);
  const offset = firstWeekday(year, month);
  const recorded = new Set(recordingDays);
  const cells: Array<number | null> = [
    ...Array.from({ length: offset }, () => null),
    ...Array.from({ length: total }, (_, index) => index + 1),
  ];
  while (cells.length % 7 !== 0) cells.push(null);

  return (
    <section className="panel playback-calendar" aria-labelledby="calendar-title">
      <div className="panel-heading">
        <h2 id="calendar-title">Calendar</h2>
        <div className="calendar-nav">
          <button
            type="button"
            className="button subtle calendar-arrow"
            aria-label="Previous month"
            onClick={() => onChangeMonth(shiftMonth(year, month, -1))}
          >
            ‹
          </button>
          <span className="calendar-month">{monthLabel(year, month)}</span>
          <button
            type="button"
            className="button subtle calendar-arrow"
            aria-label="Next month"
            onClick={() => onChangeMonth(shiftMonth(year, month, 1))}
          >
            ›
          </button>
        </div>
      </div>

      <div className="calendar-grid" role="grid" aria-label={monthLabel(year, month)}>
        {WEEKDAYS.map((name) => (
          <span key={name} className="calendar-weekday" role="columnheader">
            {name}
          </span>
        ))}
        {cells.map((day, index) => {
          if (day === null) {
            return (
              <span key={`empty-${index}`} className="calendar-day empty" aria-hidden="true" />
            );
          }
          const hasRecording = recorded.has(day);
          const selected = selectedDay === day;
          return (
            <button
              key={day}
              type="button"
              role="gridcell"
              className={`calendar-day${hasRecording ? ' has-recording' : ''}${
                selected ? ' selected' : ''
              }`}
              aria-pressed={selected}
              aria-label={`${monthLabel(year, month)} ${day}${
                hasRecording ? ', has recordings' : ''
              }`}
              disabled={!hasRecording || loading}
              onClick={() => onSelectDay(day)}
            >
              {day}
              {hasRecording ? <span className="calendar-dot" aria-hidden="true" /> : null}
            </button>
          );
        })}
      </div>

      <p className="muted small calendar-note">
        {loading
          ? 'Loading recording days…'
          : `${recordingDays.length} day${recordingDays.length === 1 ? '' : 's'} with recordings this month.`}
      </p>
    </section>
  );
}
