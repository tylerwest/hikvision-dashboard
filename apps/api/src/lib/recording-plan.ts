import { asArray, asRecord, booleanValue, child, textValue, type XmlRecord } from '../isapi/xml.js';
import { ValidationError, validateClockTime } from '../write/validate.js';

export const WEEK_DAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

export type WeekDay = (typeof WEEK_DAYS)[number];

export interface RecordingDay {
  day: WeekDay;
  startTime: string;
  endTime: string;
  record: boolean;
  log: boolean;
  saveImg: boolean;
  recordingMode: string;
}

export interface RecordingPlanDocument {
  trackId: string;
  hash: string;
  days: RecordingDay[];
}

export function readRecordingPlan(
  document: unknown,
  trackId: string,
  hash: string,
): RecordingPlanDocument {
  const root = asRecord(asRecord(document).Track);
  const actions = scheduleActions(root);
  const byDay = new Map<string, XmlRecord>();
  for (const action of actions) {
    const start = asRecord(child(action, 'ScheduleActionStartTime'));
    const day = textValue(child(start, 'DayOfWeek'));
    if (day && !byDay.has(day)) byDay.set(day, action);
  }

  return {
    trackId,
    hash,
    days: WEEK_DAYS.map((day) => {
      const action = byDay.get(day);
      const start = asRecord(child(action, 'ScheduleActionStartTime'));
      const end = asRecord(child(action, 'ScheduleActionEndTime'));
      const flags = asRecord(child(action, 'Actions'));
      return {
        day,
        startTime: textValue(child(start, 'TimeOfDay')) ?? '00:00:00',
        endTime: textValue(child(end, 'TimeOfDay')) ?? '00:00:00',
        record: booleanValue(child(flags, 'Record')) ?? true,
        log: booleanValue(child(flags, 'Log')) ?? false,
        saveImg: booleanValue(child(flags, 'SaveImg')) ?? false,
        recordingMode: textValue(child(flags, 'ActionRecordingMode')) ?? 'CMR',
      };
    }),
  };
}

export function validateRecordingPlanDraft(value: unknown): RecordingDay[] {
  if (!Array.isArray(value)) throw new ValidationError('A seven-day recording plan is required.');
  if (value.length !== WEEK_DAYS.length) {
    throw new ValidationError('The recording plan must contain exactly seven days.');
  }

  const days = value.map((entry, index): RecordingDay => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ValidationError(`Day ${index + 1} is invalid.`);
    }
    const record = entry as Record<string, unknown>;
    const day = WEEK_DAYS[index]!;
    if (record.day !== day) {
      throw new ValidationError(`Day ${index + 1} must be ${day}.`);
    }
    const recordingMode =
      typeof record.recordingMode === 'string' && record.recordingMode.trim()
        ? record.recordingMode.trim()
        : 'CMR';
    return {
      day,
      startTime: validateClockTime(record.startTime, `${day} start time`),
      endTime: validateClockTime(record.endTime, `${day} end time`),
      record: record.record === true,
      log: record.log === true,
      saveImg: record.saveImg === true,
      recordingMode,
    };
  });

  if (!days.some((entry) => entry.record || entry.log || entry.saveImg)) {
    throw new ValidationError('At least one day must have a recording action enabled.');
  }
  return days;
}

/**
 * Apply the seven-day draft to the device document. Existing ScheduleAction
 * entries keep their GUIDs, DST flag, descriptions, and any unknown fields; only
 * the start/end times and the three action booleans are replaced.
 */
export function applyRecordingPlan(document: unknown, days: RecordingDay[]): unknown {
  const root = asRecord(asRecord(document).Track);
  const actions = scheduleActions(root);
  const byDay = new Map<string, XmlRecord>();
  for (const action of actions) {
    const start = asRecord(child(action, 'ScheduleActionStartTime'));
    const day = textValue(child(start, 'DayOfWeek'));
    if (day && !byDay.has(day)) byDay.set(day, action);
  }

  const template = actions[0];
  const nextActions = days.map((entry, index) => {
    const action = byDay.get(entry.day) ?? cloneActionTemplate(template, index + 1);
    action.id = String(action.id ?? index + 1);
    const start = ensureRecord(action, 'ScheduleActionStartTime');
    start.DayOfWeek = entry.day;
    start.TimeOfDay = entry.startTime;
    const end = ensureRecord(action, 'ScheduleActionEndTime');
    end.DayOfWeek = endDay(entry);
    end.TimeOfDay = entry.endTime;
    const flags = ensureRecord(action, 'Actions');
    flags.Record = String(entry.record);
    flags.Log = String(entry.log);
    flags.SaveImg = String(entry.saveImg);
    flags.ActionRecordingMode = entry.recordingMode;
    return action;
  });

  const blockList = ensureRecord(asRecord(child(root, 'TrackSchedule')), 'ScheduleBlockList');
  const block = asRecord(asArray<XmlRecord>(blockList.ScheduleBlock)[0]);
  if (Object.keys(block).length === 0) {
    blockList.ScheduleBlock = { ScheduleAction: nextActions };
  } else {
    block.ScheduleAction = nextActions;
  }
  return document;
}

/** End day is the next day for all-day and overnight windows. */
export function endDay(entry: RecordingDay): WeekDay {
  if (entry.endTime > entry.startTime) return entry.day;
  const index = WEEK_DAYS.indexOf(entry.day);
  return WEEK_DAYS[(index + 1) % WEEK_DAYS.length]!;
}

function scheduleActions(root: XmlRecord): XmlRecord[] {
  const trackSchedule = asRecord(child(root, 'TrackSchedule'));
  const blockList = asRecord(child(trackSchedule, 'ScheduleBlockList'));
  const block = asRecord(asArray<XmlRecord>(blockList.ScheduleBlock)[0]);
  return asArray<XmlRecord>(block.ScheduleAction);
}

function cloneActionTemplate(template: XmlRecord | undefined, id: number): XmlRecord {
  if (template) {
    const copy = JSON.parse(JSON.stringify(template)) as XmlRecord;
    copy.id = String(id);
    return copy;
  }
  return { id: String(id) };
}

function ensureRecord(parent: XmlRecord, key: string): XmlRecord {
  const current = parent[key];
  if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
    return current as XmlRecord;
  }
  const created: XmlRecord = {};
  parent[key] = created;
  return created;
}

/** Compare the read-back plan with what was submitted. */
export function planMatches(document: unknown, days: RecordingDay[]): boolean {
  const plan = readRecordingPlan(document, '', '');
  return days.every((entry, index) => {
    const actual = plan.days[index];
    return (
      actual !== undefined &&
      actual.day === entry.day &&
      actual.startTime === entry.startTime &&
      actual.endTime === entry.endTime &&
      actual.record === entry.record &&
      actual.log === entry.log &&
      actual.saveImg === entry.saveImg
    );
  });
}
