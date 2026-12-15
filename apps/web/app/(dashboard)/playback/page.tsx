'use client';

import { Suspense } from 'react';
import { ExportPanel } from '@/components/playback/export-panel';
import { PlaybackCalendar } from '@/components/playback/calendar';
import { PlaybackPlayer } from '@/components/playback/player';
import { PlaybackTimeline } from '@/components/playback/timeline';
import { TransportControls } from '@/components/playback/transport-controls';
import { Freshness } from '@/components/shell/freshness';
import { useToast } from '@/components/shell/toast-provider';
import { usePlaybackController } from '@/hooks/use-playback-controller';
import { usePlaybackSegments } from '@/hooks/use-playback-status';
import { durationLabel, monthLabel, shiftMonth } from '@/lib/dates';
import { queryFreshness } from '@/lib/query';
import { STATUS_MS } from '@/lib/refresh';
import { recordingDurationSeconds, recordingLabel } from '@/lib/recordings';

export default function PlaybackPage() {
  return (
    <Suspense
      fallback={
        <section className="panel live-loading" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>Loading playback…</p>
        </section>
      }
    >
      <PlaybackPageInner />
    </Suspense>
  );
}

function PlaybackPageInner() {
  const playback = usePlaybackController();
  const playbackStatus = usePlaybackSegments(playback.channel, playback.dayRange);
  const { channels, streams, exportJob } = playback;
  const { notify } = useToast();
  const freshness = queryFreshness(playback.days, { pollMs: STATUS_MS });

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Playback</h1>
          <p className="muted">
            Browse recorded days, scrub the timeline, and download a segment as MP4.
          </p>
        </div>
        <div className="editor-row">
          <button
            className="button primary"
            type="button"
            onClick={() => void playback.handleLatest()}
            disabled={playback.latestBusy}
          >
            {playback.latestBusy ? 'Searching…' : 'Latest'}
          </button>
        </div>
      </div>

      <Freshness freshness={freshness} label="Updated" />

      {playback.archiveEmpty ? (
        <section className="panel empty-panel" role="status">
          <h2>No recordings found</h2>
          <p className="muted">
            The archive is empty for the last {playback.latestSearchMonths} months (checked back to{' '}
            {playback.archiveEmpty}).
          </p>
          <button
            className="button"
            type="button"
            onClick={() => void playback.handleLatest()}
            disabled={playback.latestBusy}
          >
            Check again
          </button>
        </section>
      ) : null}

      <div className="playback-layout">
        <div className="playback-sidebar">
          {playback.days.isError ? (
            <section className="panel empty-panel" role="alert">
              <p className="muted">
                Could not read the archive for {monthLabel(playback.year, playback.month)}.
              </p>
              <button
                className="button"
                type="button"
                onClick={() => void playback.days.refetch()}
                disabled={playback.days.isFetching}
              >
                Try again
              </button>
              {!playback.days.data ? (
                <div className="calendar-nav">
                  <button
                    type="button"
                    className="button subtle calendar-arrow"
                    aria-label="Previous month"
                    onClick={() =>
                      playback.handleChangeMonth(shiftMonth(playback.year, playback.month, -1))
                    }
                  >
                    ‹
                  </button>
                  <span className="calendar-month">
                    {monthLabel(playback.year, playback.month)}
                  </span>
                  <button
                    type="button"
                    className="button subtle calendar-arrow"
                    aria-label="Next month"
                    onClick={() =>
                      playback.handleChangeMonth(shiftMonth(playback.year, playback.month, 1))
                    }
                  >
                    ›
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}
          {playback.days.isError && !playback.days.data ? null : (
            <PlaybackCalendar
              year={playback.year}
              month={playback.month}
              recordingDays={playback.days.data?.days ?? []}
              selectedDay={playback.selectedDay}
              onSelectDay={playback.handleSelectDay}
              onChangeMonth={playback.handleChangeMonth}
              loading={playback.days.isPending || playback.days.isFetching}
            />
          )}

          <section className="panel playback-recordings" aria-labelledby="recordings-title">
            <div className="panel-heading">
              <h2 id="recordings-title">Segments</h2>
              <label className="playback-channel">
                <span className="stat-label">Channel</span>
                <select
                  value={playback.channel}
                  onChange={(event) => playback.handleChangeChannel(Number(event.target.value))}
                  aria-label="Playback channel"
                >
                  {(
                    channels.data ?? [
                      {
                        id: 1,
                        name: 'Channel 1',
                        online: true,
                        streams: { main: null, sub: null },
                        snapshotUrl: '/api/channels/1/snapshot',
                      },
                    ]
                  ).map((item) => (
                    <option key={item.id} value={item.id}>
                      CH {item.id} · {item.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {playback.selectedDay === null ? (
              <p className="muted small">Pick a day with a dot in the calendar.</p>
            ) : playback.recordings.isPending ? (
              <p className="muted small">
                <span className="spinner small" aria-hidden="true" /> Loading segments…
              </p>
            ) : playback.recordings.isError ? (
              <div className="panel empty-panel" role="alert">
                <p className="muted">
                  Could not read the archive for {monthLabel(playback.year, playback.month)}.
                </p>
                <button
                  className="button"
                  type="button"
                  onClick={() => void playback.recordings.refetch()}
                  disabled={playback.recordings.isFetching}
                >
                  Try again
                </button>
              </div>
            ) : playback.noRecordings ? (
              <p className="muted small">
                No segments were returned for {playback.selectedDay}.{' '}
                <button
                  className="button subtle"
                  type="button"
                  onClick={() => void playback.handleLatest()}
                  disabled={playback.latestBusy}
                >
                  Go to latest
                </button>
              </p>
            ) : (
              <ul className="recording-list">
                {playback.recordingList.map((item) => {
                  const active = playback.selected?.playbackUri === item.playbackUri;
                  const preparing = playback.downloadUri === item.playbackUri;
                  return (
                    <li key={item.playbackUri} className="recording-row">
                      <button
                        type="button"
                        className={`recording-item${active ? ' selected' : ''}`}
                        aria-pressed={active}
                        onClick={() => playback.handleSelectRecording(item)}
                      >
                        <span className="recording-time">{recordingLabel(item)}</span>
                        <span className="recording-meta">
                          <span className="muted small">
                            {durationLabel(recordingDurationSeconds(item))} · {item.codec}
                          </span>
                          {item.corrupt ? (
                            <span className="pill pill-warning recording-corrupt">Corrupt</span>
                          ) : null}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="button subtle recording-download"
                        onClick={() => playback.handleDownload(item)}
                        disabled={preparing || playback.exportJob.starting}
                        aria-label={`Download segment ${recordingLabel(item)}`}
                      >
                        {preparing ? 'Preparing…' : 'Download'}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>

        <div className="playback-main">
          <section className="panel playback-panel" aria-label="Playback">
            <PlaybackPlayer
              key={playback.playerAttempt}
              media={streams.data ?? null}
              videoRef={playback.videoRef}
              session={playback.playback.session}
              hasSelection={Boolean(playback.selected)}
              playing={playback.playing}
              rate={playback.rate}
              recordingEndMs={playback.selectedEndMs || undefined}
              onTime={playback.handleTime}
              onEnded={playback.handleEnded}
              onError={(message) => notify(message, 'error')}
              onAutoplayBlocked={() => playback.setPlaying(false)}
              onCancel={playback.handleCancelPlayback}
              onRetryPlayback={playback.handleRetryPlayback}
              onConnectingChange={playback.setPlayerConnecting}
            />

            <TransportControls
              playing={playback.playing}
              rate={playback.rate}
              positionMs={playback.positionMs}
              recordingEndMs={playback.selectedEndMs}
              disabled={
                !playback.selected ||
                !streams.data ||
                playback.playerConnecting ||
                playback.playback.busy
              }
              canSkipPrevious={playback.canSkipPrevious}
              canSkipNext={playback.canSkipNext}
              onTogglePlay={playback.handleTogglePlay}
              onSkipSegment={playback.handleSkipSegment}
              onRate={playback.setRate}
              onSkip={playback.handleSkip}
              onSnapshot={() => void playback.handleSnapshot()}
              snapshotBusy={playback.snapshotBusy}
            />
          </section>

          <PlaybackTimeline
            recordings={playback.recordingList}
            dayStartMs={playback.dayRange?.startMs ?? 0}
            dayEndMs={playback.dayRange?.endMs ?? 1}
            positionMs={playback.positionMs}
            selectedUri={playback.selected?.playbackUri ?? null}
            onSeek={playback.handleSeek}
            disabled={playback.playerConnecting || playback.playback.busy}
            status={playbackStatus.data ?? null}
          />

          {exportJob.job ? <ExportPanel job={exportJob.job} onReset={exportJob.reset} /> : null}
        </div>
      </div>
    </>
  );
}
