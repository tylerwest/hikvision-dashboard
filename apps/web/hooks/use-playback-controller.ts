'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from '@/components/shell/toast-provider';
import { useExportJob, usePlayback } from '@/hooks/use-playback';
import { recordingQueryKeys, useRecordingDays, useRecordings } from '@/hooks/use-recordings';
import { apiFetch } from '@/lib/api';
import { reportClientEvent } from '@/lib/client-events';
import { clamp, dayWindow, formatDate, formatClock, monthLabel } from '@/lib/dates';
import {
  isTerminalExport,
  type RecordingDaysDocument,
  type RecordingItem,
  type RecordingsDocument,
} from '@/lib/recordings';
import { useChannels, useHealth, useSession, useStreams } from '@/lib/query';

const FRAME_MS = 40;
const MAX_SNAPSHOT_WINDOW_MS = 5_000;
const LATEST_SEARCH_MONTHS = 12;
/** Media kept on both sides of a local-seek target so rendering has room. */
export const LOCAL_SEEK_MARGIN_SECONDS = 0.5;

export interface BufferedRangeLike {
  start: number;
  end: number;
}

/**
 * Resolve a local seek target against the buffered ranges. Returns the
 * target time when it sits inside one range with the margin kept on both
 * edges (the tail margin mirrors the existing 0.5 s guard); otherwise null,
 * and the caller falls back to restarting the session.
 */
export function localSeekTargetInBuffer(
  ranges: readonly BufferedRangeLike[],
  targetTime: number,
  marginSeconds: number = LOCAL_SEEK_MARGIN_SECONDS,
): number | null {
  if (!Number.isFinite(targetTime) || targetTime < 0) return null;
  for (const range of ranges) {
    if (
      Number.isFinite(range.start) &&
      Number.isFinite(range.end) &&
      targetTime >= range.start + marginSeconds &&
      targetTime <= range.end - marginSeconds
    ) {
      return targetTime;
    }
  }
  return null;
}

/** Selection, device-clock bootstrap, media session, and notices for playback. */
export function usePlaybackController() {
  const session = useSession();
  const health = useHealth();
  const channels = useChannels();
  const streams = useStreams();
  const csrfToken = session.data?.csrfToken;

  const [channel, setChannel] = useState(1);
  const [year, setYear] = useState(() => new Date().getUTCFullYear());
  const [month, setMonth] = useState(() => new Date().getUTCMonth() + 1);
  const [selectedDay, setSelectedDay] = useState<number | null>(() => new Date().getUTCDate());
  const [selected, setSelected] = useState<RecordingItem | null>(null);
  const [positionMs, setPositionMs] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playerConnecting, setPlayerConnecting] = useState(false);
  const [playerAttempt, setPlayerAttempt] = useState(0);
  const startAtGenerationRef = useRef(0);
  const [rate, setRate] = useState(1);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const { notify } = useToast();
  const initialisedRange = useRef(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const playback = usePlayback(csrfToken);
  const exportJob = useExportJob(csrfToken);
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const [latestBusy, setLatestBusy] = useState(false);
  const [archiveEmpty, setArchiveEmpty] = useState<string | null>(null);
  const [downloadUri, setDownloadUri] = useState<string | null>(null);

  const deepLink = useMemo(() => {
    const channelValue = Number(searchParams.get('channel'));
    const startValue = searchParams.get('start');
    const endValue = searchParams.get('end');
    const startMs = startValue ? Date.parse(startValue) : Number.NaN;
    const endMs = endValue ? Date.parse(endValue) : Number.NaN;
    return {
      channel: Number.isInteger(channelValue) && channelValue > 0 ? channelValue : null,
      startMs: Number.isFinite(startMs) ? startMs : null,
      endMs: Number.isFinite(endMs) ? endMs : null,
      autoplay: searchParams.get('autoplay') === '1',
    };
  }, [searchParams]);
  const appliedDeepLink = useRef(false);
  const pendingStartMs = useRef<number | null>(null);
  const pendingEndMs = useRef<number | null>(null);
  const pendingAutoplay = useRef(false);

  const days = useRecordingDays(channel, year, month);
  const dayRange = useMemo(
    () => (selectedDay ? dayWindow(year, month, selectedDay) : null),
    [selectedDay, year, month],
  );
  const recordings = useRecordings(channel, dayRange);

  // The device search widens by a day to survive the broken device clock. Keep
  // only the selected day and show the newest segment first.
  const recordingList = useMemo(() => {
    if (!dayRange) return [];
    return segmentsInDay(recordings.data?.items ?? [], dayRange.startMs, dayRange.endMs).sort(
      (left, right) => Date.parse(right.start) - Date.parse(left.start),
    );
  }, [recordings.data, dayRange]);

  const selectedStartMs = selected ? Date.parse(selected.start) : 0;
  const selectedEndMs = selected ? Date.parse(selected.end) : 0;

  const startAt = useCallback(
    async (recording: RecordingItem, atMs: number, autoplay: boolean) => {
      const generation = ++startAtGenerationRef.current;
      const start = clamp(atMs, Date.parse(recording.start), Date.parse(recording.end) - FRAME_MS);
      setSelected(recording);
      setPositionMs(start);
      setPlaying(autoplay);
      // Mount a fresh player for every explicit open, before the new session
      // arrives. Clicking the segment that is already open reuses the same
      // device source name, so without a new element the player would resume
      // where it was instead of starting over.
      setPlayerAttempt((value) => value + 1);
      const session = await playback.start(
        recording,
        new Date(start).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      );
      if (generation !== startAtGenerationRef.current) return;
      // A refused or failed start must not leave the controls claiming playback.
      if (!session) setPlaying(false);
    },
    [playback],
  );

  /**
   * Select a segment without opening a device download. The NVR serves one
   * download at a time, so browsing the day leaves the device free; Play opens
   * the session when the operator wants video.
   */
  const selectSegment = useCallback((recording: RecordingItem, atMs: number) => {
    const start = clamp(atMs, Date.parse(recording.start), Date.parse(recording.end) - FRAME_MS);
    setSelected(recording);
    setPositionMs(start);
    setPlaying(false);
  }, []);

  // A deep link from the events list wins over the device-clock default:
  // select its channel, month, and day, then let the segment effect clamp to
  // the recording that contains the requested time.
  useEffect(() => {
    if (appliedDeepLink.current) return;
    appliedDeepLink.current = true;
    if (deepLink.channel !== null) setChannel(deepLink.channel);
    if (deepLink.startMs === null) return;
    const date = new Date(deepLink.startMs);
    setYear(date.getUTCFullYear());
    setMonth(date.getUTCMonth() + 1);
    setSelectedDay(date.getUTCDate());
    pendingStartMs.current = deepLink.startMs;
    pendingEndMs.current = deepLink.endMs;
    pendingAutoplay.current = deepLink.autoplay;
    initialisedRange.current = true;
  }, [deepLink]);

  // The first view follows the device clock so it lands on the month and day
  // that actually have footage. A missing or unreadable device time falls back
  // to the browser clock.
  useEffect(() => {
    if (initialisedRange.current || deepLink.startMs !== null) return;
    if (!health.data) return;
    initialisedRange.current = true;
    const deviceMs = health.data.clock?.deviceTime
      ? Date.parse(health.data.clock.deviceTime)
      : Number.NaN;
    const current = Number.isFinite(deviceMs) ? new Date(deviceMs) : new Date();
    setYear(current.getUTCFullYear());
    setMonth(current.getUTCMonth() + 1);
    setSelectedDay(current.getUTCDate());
  }, [health.data, deepLink.startMs]);

  // A day with recordings opens on the newest segment, ready to play, without
  // taking the device. A deep link overrides that and starts at the event time.
  useEffect(() => {
    const items = recordingList;
    if (items.length === 0) {
      setSelected(null);
      setPositionMs(null);
      setPlaying(false);
      return;
    }

    const pending = pendingStartMs.current;
    if (pending !== null) {
      pendingStartMs.current = null;
      const pendingEnd = pendingEndMs.current;
      pendingEndMs.current = null;
      const autoplay = pendingAutoplay.current;
      pendingAutoplay.current = false;
      const target = segmentForLink(items, pending, pendingEnd) ?? segmentAt(items, pending);
      if (target) {
        setArchiveEmpty(null);
        // Only a link that asks to autoplay opens the device; otherwise leave
        // it free so timeline previews work.
        if (autoplay) void startAt(target, pending, true);
        else selectSegment(target, pending);
        return;
      }
    }

    if (selected && items.some((item) => item.playbackUri === selected.playbackUri)) return;
    const first = items[0];
    if (!first) return;
    // Open on the newest segment, but wait for Play before taking the device.
    selectSegment(first, Date.parse(first.start));
  }, [recordingList, selected, startAt, selectSegment]);

  useEffect(() => {
    if (playback.error) notify(playback.error, 'error');
  }, [playback.error, notify]);

  useEffect(() => {
    if (exportJob.error) notify(exportJob.error, 'error');
  }, [exportJob.error, notify]);

  useEffect(() => {
    if (!downloadUri || !exportJob.job) return;
    if (!isTerminalExport(exportJob.job.status)) return;
    setDownloadUri(null);
    if (exportJob.job.status === 'succeeded') {
      notify('Download started.', 'info');
    } else {
      notify(exportJob.job.error ?? 'The download did not finish. Try again.', 'error');
    }
  }, [downloadUri, exportJob.job, notify]);

  const handleSelectDay = (day: number) => {
    setSelectedDay(day);
    setSelected(null);
    setPositionMs(null);
    setPlaying(false);
    void playback.stop();
  };

  /** Clicking a segment opens it from its first second and starts playing. */
  const handleSelectRecording = (recording: RecordingItem) => {
    reportClientEvent({
      type: 'playback.select',
      data: { channel: recording.channel, startMs: Date.parse(recording.start) },
    });
    void startAt(recording, Date.parse(recording.start), true);
  };

  /**
   * Seek inside the already-buffered MSE range without restarting the device
   * session. The bridge rebases timestamps to the session start, so recorded
   * time maps to video time by subtracting it. Returns false when the target
   * is not buffered (or no session is open) and the caller must restart.
   */
  const tryLocalSeek = (recording: RecordingItem, targetMs: number): boolean => {
    const video = videoRef.current;
    const sess = playback.session;
    if (!video || !sess || !selected) return false;
    if (video.readyState === 0 || video.seeking || video.ended) return false;
    if (recording.playbackUri !== selected.playbackUri) return false;
    const sessionStartMs = Date.parse(sess.start);
    if (!Number.isFinite(sessionStartMs)) return false;
    const targetTime = (targetMs - sessionStartMs) / 1_000;
    let ranges: BufferedRangeLike[];
    try {
      const buffered = video.buffered;
      ranges = Array.from({ length: buffered.length }, (_, index) => ({
        start: buffered.start(index),
        end: buffered.end(index),
      }));
    } catch {
      return false;
    }
    if (localSeekTargetInBuffer(ranges, targetTime) === null) return false;
    try {
      video.currentTime = targetTime;
    } catch {
      return false;
    }
    setPositionMs(targetMs);
    return true;
  };

  const handleSeek = (atMs: number) => {
    if (playback.busy || playerConnecting) return;
    // Drag across the day, not just inside the selected segment: start the
    // recording that covers the released time (or the nearest earlier one).
    const target = segmentAt(recordingList, atMs);
    if (!target) return;
    const targetMs = clamp(atMs, Date.parse(target.start), Date.parse(target.end) - FRAME_MS);
    const local = tryLocalSeek(target, targetMs);
    reportClientEvent({ type: 'playback.seek', data: { targetMs, local } });
    if (local) return;
    void startAt(target, atMs, playing);
  };

  const handleTogglePlay = () => {
    if (playback.busy || playerConnecting) return;
    if (!selected) return;
    if (!playback.session) {
      void startAt(selected, positionMs ?? selectedStartMs, true);
      return;
    }
    setPlaying((value) => !value);
  };

  /**
   * Skip to the previous or next recorded segment instead of a single frame.
   * Back from mid-segment lands on this segment's start; back again (or Next)
   * lands on the neighbouring segment's start. The player stops rather than
   * opening a new device session until the operator presses Play.
   */
  const handleSkipSegment = (direction: -1 | 1) => {
    if (playback.busy || playerConnecting) return;
    if (!selected || positionMs === null) return;
    const index = recordingList.findIndex((item) => item.playbackUri === selected.playbackUri);
    const goTo = (recording: RecordingItem, atMs: number) => {
      setPlaying(false);
      if (recording.playbackUri === selected.playbackUri && tryLocalSeek(recording, atMs)) return;
      void startAt(recording, atMs, false);
    };
    if (direction < 0) {
      if (positionMs > Date.parse(selected.start) + 500) {
        goTo(selected, Date.parse(selected.start));
        return;
      }
      const older = index >= 0 ? (recordingList[index + 1] ?? null) : null;
      if (older) goTo(older, Date.parse(older.start));
      return;
    }
    const newer = index > 0 ? (recordingList[index - 1] ?? null) : null;
    if (newer) goTo(newer, Date.parse(newer.start));
  };

  const handleSkip = (seconds: number) => {
    if (playback.busy || playerConnecting) return;
    if (!selected || positionMs === null) return;
    const at = positionMs + seconds * 1_000;
    // A skip may cross into the next or previous recording; start whichever
    // segment covers the target time (or the nearest earlier one at a gap).
    const target = segmentAt(recordingList, at);
    if (!target) return;
    const clamped = clamp(at, Date.parse(target.start), Date.parse(target.end) - FRAME_MS);
    // At a day edge the target is the current frame; do not reopen the source.
    if (target === selected && Math.abs(clamped - positionMs) < 500) return;
    if (tryLocalSeek(target, clamped)) return;
    void startAt(target, at, playing);
  };

  /**
   * Left/Right seek ten seconds anywhere on the page, including while a
   * transport button (Play/Pause) has focus. Text controls and links keep their
   * own arrow behaviour; the timeline handles the keys itself and prevents the
   * default, so this listener skips handled events.
   */
  const skipRef = useRef(handleSkip);
  skipRef.current = handleSkip;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, select, textarea, a, [contenteditable="true"]') ?? false) {
        return;
      }
      event.preventDefault();
      skipRef.current(event.key === 'ArrowLeft' ? -10 : 10);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  /** Cancel a connecting attempt: the player aborts its fetch, this stops the session. */
  const handleCancelPlayback = () => {
    reportClientEvent({ type: 'playback.stop', data: { reason: 'cancel' } });
    setPlaying(false);
    void playback.stop();
  };

  /** Reopen the selected recording at the current position, playing. */
  const handleRetryPlayback = () => {
    if (playback.busy || playerConnecting) return;
    if (!selected) return;
    void startAt(selected, positionMs ?? selectedStartMs, true);
  };

  const handleTime = useCallback(
    (recordedMs: number) => {
      // A timeupdate from the previous source can arrive just after a new
      // session starts, which would place the clock outside the open
      // recording. Keep the transport inside the selected segment.
      if (selected && (recordedMs < selectedStartMs || recordedMs > selectedEndMs)) return;
      setPositionMs((current) => {
        if (current !== null && Math.abs(current - recordedMs) < 250) return current;
        return recordedMs;
      });
    },
    [selected, selectedEndMs, selectedStartMs],
  );

  /**
   * Natural end of a segment: open the next recorded segment in the day and
   * keep playing. A failed stream (ended early) or the last segment stops.
   */
  const handleEnded = useCallback(
    (naturalEnd: boolean) => {
      if (!naturalEnd || !selected) {
        setPlaying(false);
        return;
      }
      const currentEnd = Date.parse(selected.end);
      let next: RecordingItem | null = null;
      for (const item of recordingList) {
        const start = Date.parse(item.start);
        if (!Number.isFinite(start) || start < currentEnd) continue;
        if (!next || start < Date.parse(next.start)) next = item;
      }
      if (!next) {
        setPlaying(false);
        return;
      }
      void startAt(next, Date.parse(next.start), true);
    },
    [selected, recordingList, startAt],
  );

  const handleSnapshot = async () => {
    if (!selected || positionMs === null) return;
    reportClientEvent({
      type: 'playback.snapshot',
      data: { channel: selected.channel, atMs: positionMs },
    });
    setSnapshotBusy(true);
    try {
      const at = new Date(positionMs).toISOString();
      const end = new Date(positionMs + MAX_SNAPSHOT_WINDOW_MS).toISOString();
      const response = await fetch(
        `/api/recordings/snapshot?channel=${selected.channel}&at=${encodeURIComponent(
          at,
        )}&end=${encodeURIComponent(end)}&playbackUri=${encodeURIComponent(selected.playbackUri)}`,
        { credentials: 'same-origin', cache: 'no-store' },
      );
      if (!response.ok) {
        throw new Error(`Snapshot failed with HTTP ${response.status}.`);
      }
      const blob = await response.blob();
      const name = `channel${selected.channel}_${formatDate(positionMs).replace(/-/g, '')}_${formatClock(
        positionMs,
      ).replace(/:/g, '')}.jpg`;
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1_000);
      notify(`Saved ${name}`, 'info');
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Snapshot failed.', 'error');
    } finally {
      setSnapshotBusy(false);
    }
  };

  const handleDownload = (recording: RecordingItem) => {
    setDownloadUri(recording.playbackUri);
    void (async () => {
      // Exports are IMKH downloads, independent of the playback session, so
      // an established player keeps streaming during the download. Only a
      // session still opening (no first frame yet) is stopped first: an
      // export started then stalled its first frame (~61 s, device gate
      // 2026-12-11). `playing` is intent set before any frame, so established
      // means a session exists, no start or stop in flight, the player
      // left its connecting state, and the element has frame data
      // (readyState >= 2) — covering playing, paused-but-open, or has ended,
      // whose last frame stays ready — kept either way. Busy also covers the
      // supersede window where the old session is already cleared but the new
      // registration is still in flight; stop() bumps the playback
      // generation, cancelling that start so it never opens a device session.
      const video = videoRef.current;
      const established =
        playback.session !== null &&
        !playback.busy &&
        !playerConnecting &&
        video !== null &&
        video.readyState >= 2;
      reportClientEvent({
        type: 'playback.download',
        data: {
          channel: recording.channel,
          startMs: Date.parse(recording.start),
          keptPlaying: established,
        },
      });
      if ((playback.session || playback.busy) && !established) {
        await playback.stop();
        setPlaying(false);
        setPositionMs(null);
      }
      const job = await exportJob.start(recording, { autoDownload: true });
      if (!job) setDownloadUri(null);
    })();
  };

  // Jump to the newest recording. Start at the device month and walk back at
  // most a year, so a wrong default month or an empty archive is recoverable.
  const handleLatest = async () => {
    if (latestBusy) return;
    setLatestBusy(true);
    setArchiveEmpty(null);

    const deviceMs = health.data?.clock?.deviceTime
      ? Date.parse(health.data.clock.deviceTime)
      : Number.NaN;
    let cursor = new Date(Number.isFinite(deviceMs) ? deviceMs : Date.now());
    let latestLabel = monthLabel(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1);
    let found: {
      year: number;
      month: number;
      day: number;
      startMs: number;
      recording: RecordingItem;
    } | null = null;

    try {
      for (let index = 0; index < LATEST_SEARCH_MONTHS && !found; index += 1) {
        const searchYear = cursor.getUTCFullYear();
        const searchMonth = cursor.getUTCMonth() + 1;
        latestLabel = monthLabel(searchYear, searchMonth);
        const daysDoc = await queryClient.fetchQuery({
          queryKey: recordingQueryKeys.days(channel, searchYear, searchMonth),
          queryFn: () =>
            apiFetch<RecordingDaysDocument>(
              `/api/recordings/days?channel=${channel}&year=${searchYear}&month=${searchMonth}`,
            ),
          staleTime: 30_000,
        });

        const day = daysDoc.days.length > 0 ? Math.max(...daysDoc.days) : null;
        if (day !== null) {
          const window = dayWindow(searchYear, searchMonth, day);
          const recordingsDoc = await queryClient.fetchQuery({
            queryKey: recordingQueryKeys.search(channel, window.start, window.end),
            queryFn: () =>
              apiFetch<RecordingsDocument>(
                `/api/recordings?channel=${channel}&start=${encodeURIComponent(
                  window.start,
                )}&end=${encodeURIComponent(window.end)}`,
              ),
            staleTime: 30_000,
          });
          // The device search widens by a day, so ignore segments that only
          // belong to the neighbouring day when resolving "latest".
          const newest = newestSegment(
            segmentsInDay(recordingsDoc.items, window.startMs, window.endMs),
          );
          if (newest) {
            found = {
              year: searchYear,
              month: searchMonth,
              day,
              startMs: Date.parse(newest.start),
              recording: newest,
            };
          }
        }

        cursor = new Date(Date.UTC(searchYear, searchMonth - 2, 1));
      }
    } catch {
      notify('Could not search the archive. Try again.', 'error');
    } finally {
      setLatestBusy(false);
    }

    if (!found) {
      setArchiveEmpty(latestLabel);
      return;
    }

    setYear(found.year);
    setMonth(found.month);
    setSelectedDay(found.day);
    setArchiveEmpty(null);
    await playback.stop();
    void startAt(found.recording, found.startMs, true);
  };

  const handleChangeMonth = ({
    year: nextYear,
    month: nextMonth,
  }: {
    year: number;
    month: number;
  }) => {
    setYear(nextYear);
    setMonth(nextMonth);
    setSelectedDay(null);
    setSelected(null);
    setPositionMs(null);
    setPlaying(false);
    void playback.stop();
  };

  const handleChangeChannel = (nextChannel: number) => {
    setChannel(nextChannel);
    // The day is an archive position, not a per-channel choice: switching
    // channel keeps it so the operator can compare the same day across cameras.
    setSelected(null);
    setPositionMs(null);
    setPlaying(false);
    void playback.stop();
  };

  // The device's current day is only useful when it has footage. On the first
  // load fall back to the newest recorded day in that month so the screen is
  // never empty while the month has recordings.
  const defaultDaySettled = useRef(false);
  useEffect(() => {
    if (defaultDaySettled.current || deepLink.startMs !== null) return;
    if (!initialisedRange.current || !days.data) return;
    defaultDaySettled.current = true;
    const available = days.data.days;
    if (selectedDay !== null && available.includes(selectedDay)) return;
    const newest = available.length > 0 ? Math.max(...available) : null;
    if (newest === null || newest === selectedDay) return;
    setSelectedDay(newest);
    setSelected(null);
    setPositionMs(null);
    setPlaying(false);
    void playback.stop();
  }, [days.data, selectedDay, deepLink.startMs, playback]);

  const noRecordings = dayRange !== null && recordings.isSuccess && recordingList.length === 0;

  const selectedIndex = recordingList.findIndex(
    (item) => item.playbackUri === selected?.playbackUri,
  );
  // No known position means nowhere to step back from, so the control stays
  // disabled instead of offering an action with no target.
  const canSkipPrevious =
    selected !== null &&
    positionMs !== null &&
    (positionMs > selectedStartMs + 500 ||
      (selectedIndex >= 0 && selectedIndex < recordingList.length - 1));
  const canSkipNext = selectedIndex > 0;

  return {
    session,
    channels,
    streams,
    playback,
    exportJob,
    channel,
    year,
    month,
    selectedDay,
    selected,
    positionMs,
    playing,
    rate,
    snapshotBusy,
    latestBusy,
    archiveEmpty,
    downloadUri,
    days,
    dayRange,
    recordings,
    selectedStartMs,
    selectedEndMs,
    videoRef,
    recordingList,
    noRecordings,
    latestSearchMonths: LATEST_SEARCH_MONTHS,
    setRate,
    setPlaying,
    playerConnecting,
    setPlayerConnecting,
    playerAttempt,
    handleCancelPlayback,
    handleRetryPlayback,
    stopPlayback: playback.stop,
    handleSelectDay,
    handleSelectRecording,
    handleSeek,
    handleTogglePlay,
    handleSkipSegment,
    canSkipPrevious,
    canSkipNext,
    handleSkip,
    handleTime,
    handleEnded,
    handleSnapshot,
    handleDownload,
    handleLatest,
    handleChangeMonth,
    handleChangeChannel,
  };
}

/** Segments that overlap the given day window. */
function segmentsInDay(items: RecordingItem[], startMs: number, endMs: number): RecordingItem[] {
  return items.filter((item) => {
    const start = Date.parse(item.start);
    const end = Date.parse(item.end);
    return Number.isFinite(start) && Number.isFinite(end) && start < endMs && end > startMs;
  });
}

/** Prefer the exact segment a deep link was built from. */
function segmentForLink(
  items: RecordingItem[],
  startMs: number,
  endMs: number | null,
): RecordingItem | null {
  if (endMs === null) return null;
  const tolerance = 1_000;
  return (
    items.find(
      (item) =>
        Math.abs(Date.parse(item.start) - startMs) <= tolerance &&
        Math.abs(Date.parse(item.end) - endMs) <= tolerance,
    ) ?? null
  );
}

/** The segment containing `atMs`, else the nearest earlier segment. */
function segmentAt(items: RecordingItem[], atMs: number): RecordingItem | null {
  const containing = items.find(
    (item) => Date.parse(item.start) <= atMs && atMs < Date.parse(item.end),
  );
  if (containing) return containing;
  let earlier: RecordingItem | null = null;
  for (const item of items) {
    if (Date.parse(item.end) <= atMs) {
      if (!earlier || Date.parse(item.end) > Date.parse(earlier.end)) earlier = item;
    }
  }
  return earlier;
}

function newestSegment(items: RecordingItem[]): RecordingItem | null {
  let newest: RecordingItem | null = null;
  for (const item of items) {
    if (!newest || Date.parse(item.start) > Date.parse(newest.start)) newest = item;
  }
  return newest;
}
