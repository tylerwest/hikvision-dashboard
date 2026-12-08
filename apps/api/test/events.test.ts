import { describe, expect, it } from 'vitest';
import { mergeEvents, recordingSource } from '../src/lib/events.js';
import { parseSearchResult, type RecordingItem } from '../src/isapi/recordings.js';

function item(overrides: Partial<RecordingItem> = {}): RecordingItem {
  return {
    channel: 1,
    trackId: 101,
    start: '2026-12-03T18:00:00Z',
    end: '2026-12-03T18:15:00Z',
    codec: 'H.264-BP',
    playbackUri: 'rtsp://192.0.2.10/Streaming/tracks/101/?name=one',
    name: 'one',
    size: 100,
    metadata: null,
    ...overrides,
  };
}

describe('event source labels', () => {
  it('maps every archive metadata token to the honest source', () => {
    expect(recordingSource('//recordType.meta.std-cgi.com/timing')).toBe('continuous');
    expect(recordingSource('continuous')).toBe('continuous');
    expect(recordingSource('motion')).toBe('motion');
    expect(recordingSource('alarm')).toBe('alarm');
    expect(recordingSource('manual')).toBe('manual');
    expect(recordingSource(null)).toBe('unknown');
    expect(recordingSource('something-new')).toBe('unknown');
  });

  it('reads the metadata descriptor from the recording search result', () => {
    const page = parseSearchResult(
      {
        CMSearchResult: {
          responseStatus: 'true',
          responseStatusStrg: 'OK',
          numOfMatches: 1,
          matchList: {
            searchMatchItem: [
              {
                trackID: '101',
                timeSpan: {
                  startTime: '2026-12-03T18:00:00Z',
                  endTime: '2026-12-03T18:15:00Z',
                },
                mediaSegmentDescriptor: {
                  contentType: 'video',
                  codecType: 'H.264-BP',
                  playbackURI: 'rtsp://192.0.2.10/Streaming/tracks/101/?name=one&size=100',
                },
                metadataMatches: {
                  metadataDescriptor: '//recordType.meta.std-cgi.com/timing',
                },
              },
            ],
          },
        },
      },
      1,
    );

    expect(page.items[0]?.metadata).toBe('//recordType.meta.std-cgi.com/timing');
    expect(mergeEvents([page.items])[0]?.source).toBe('continuous');
  });

  it('carries the parsed metadata through the merged event list', () => {
    const events = mergeEvents([
      [item({ metadata: 'timing', playbackUri: 'rtsp://device/one' })],
      [item({ metadata: 'motion', playbackUri: 'rtsp://device/two' })],
    ]);

    expect(events.map((event) => event.source).sort()).toEqual(['continuous', 'motion']);
  });
});
