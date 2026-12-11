'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useExportJob, usePlayback } from '@/hooks/use-playback';
import { recordingQueryKeys, useRecordingDays, useRecordings } from '@/hooks/use-recordings';
import { apiFetch } from '@/lib/api';
import { clamp, dayWindow, formatDate, formatClock, monthLabel } from '@/lib/dates';
import {
  isTerminalExport,
  type RecordingDaysDocument,
  type RecordingItem,
  type RecordingsDocument,
} from '@/lib/recordings';
import { useChannels, useHealth, useSession, useStreams } from '@/lib/query';

const FRAME_MS = 40;
/**
 * The device records at 25 fps but its playback timestamps (`starttime`) only
 * have one-second precision, and a session restart truncates to that second,
 * so a frame step advances the restart by one second (~25 frames). Steps and
 * small seeks that land inside the already-buffered MSE range are done
 * locally on the element instead (see `tryLocalSeek`), avoiding a session
 * restart — and the device-side session teardown that comes with it.
 */
const FRAME_STEP_MS = 1_000;
const MAX_SNAPSHOT_WINDOW_MS = 5_000;
const LATEST_SEARCH_MONTHS = 12;

export type PlaybackNotice = { tone: 'error' | 'info'; message: string };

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
  const [rate, setRate] = useState(1);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [notice, setNotice] = useState<PlaybackNotice | null>(null);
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
      const start = clamp(atMs, Date.parse(recording.start), Date.parse(recording.end) - FRAME_MS);
      setSelected(recording);
      setPositionMs(start);
      setPlaying(autoplay);
      const session = await playback.start(
        recording,
        new Date(start).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      );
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

  // A day with recordings opens on the newest segment and plays it from the
  // start. A deep link overrides that and starts at the requested event time.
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
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (playback.error) setNotice({ tone: 'error', message: playback.error });
  }, [playback.error]);

  useEffect(() => {
    if (exportJob.error) setNotice({ tone: 'error', message: exportJob.error });
  }, [exportJob.error]);

  useEffect(() => {
    if (!downloadUri || !exportJob.job) return;
    if (!isTerminalExport(exportJob.job.status)) return;
    setDownloadUri(null);
    if (exportJob.job.status === 'succeeded') {
      setNotice({ tone: 'info', message: 'Download started.' });
    } else {
      setNotice({
        tone: 'error',
        message: exportJob.job.error ?? 'The download did not finish. Try again.',
      });
    }
  }, [downloadUri, exportJob.job]);

  const handleSelectDay = (day: number) => {
    setSelectedDay(day);
    setSelected(null);
    setPositionMs(null);
    setPlaying(false);
    void playback.stop();
  };

  const handleSelectRecording = (recording: RecordingItem) => {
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
    if (recording.playbackUri !== selected.playbackUri) return false;
    const sessionStartMs = Date.parse(sess.start);
    if (!Number.isFinite(sessionStartMs)) return false;
    const targetTime = (targetMs - sessionStartMs) / 1_000;
    if (targetTime < 0) return false;
    const buffered = video.buffered;
    for (let i = 0; i < buffered.length; i += 1) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      // Keep a small tail after the target so playback/rendering has media
      // to work with; targets at the very edge fall back to a restart.
      if (targetTime >= start && targetTime <= end - 0.5) {
        video.currentTime = targetTime;
        setPositionMs(targetMs);
        return true;
      }
    }
    return false;
  };

  const handleSeek = (atMs: number) => {
    // Drag across the day, not just inside the selected segment: start the
    // recording that covers the released time (or the nearest earlier one).
    const target = segmentAt(recordingList, atMs);
    if (!target) return;
    if (
      tryLocalSeek(target, clamp(atMs, Date.parse(target.start), Date.parse(target.end) - FRAME_MS))
    ) {
      return;
    }
    void startAt(target, atMs, playing);
  };

  const handleTogglePlay = () => {
    if (!selected) return;
    if (!playback.session) {
      void startAt(selected, positionMs ?? selectedStartMs, true);
      return;
    }
    setPlaying((value) => !value);
  };

  const handleStep = (direction: -1 | 1) => {
    if (!selected || positionMs === null) return;
    const target = clamp(
      positionMs + direction * FRAME_STEP_MS,
      Date.parse(selected.start),
      Date.parse(selected.end) - FRAME_MS,
    );
    setPlaying(false);
    if (tryLocalSeek(selected, target)) return;
    void startAt(selected, target, false);
  };

  const handleSkip = (seconds: number) => {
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

  const handleSnapshot = async () => {
    if (!selected || positionMs === null) return;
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
      setNotice({ tone: 'info', message: `Saved ${name}` });
    } catch (error) {
      setNotice({
        tone: 'error',
        message: error instanceof Error ? error.message : 'Snapshot failed.',
      });
    } finally {
      setSnapshotBusy(false);
    }
  };

  const handleDownload = (recording: RecordingItem) => {
    setNotice(null);
    setDownloadUri(recording.playbackUri);
    void (async () => {
      // This firmware refuses a segment download while a playback stream is
      // open. Stop the player first so the download starts immediately instead
      // of falling back to a second RTSP session that never connects.
      if (playback.session) {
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
    setNotice(null);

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
      setNotice({ tone: 'error', message: 'Could not search the archive. Try again.' });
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
    setSelectedDay(null);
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
    notice,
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
    setNotice,
    stopPlayback: playback.stop,
    handleSelectDay,
    handleSelectRecording,
    handleSeek,
    handleTogglePlay,
    handleStep,
    handleSkip,
    handleTime,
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
