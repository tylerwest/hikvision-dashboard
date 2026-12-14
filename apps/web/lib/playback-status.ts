/** Mirrors the timeline overlay contract from `GET /api/playback/segments`. */

export type PreviewState = 'missing' | 'indexing' | 'partial' | 'complete' | 'corrupt' | 'error';

export interface PreviewSegment {
  segmentStart: string;
  segmentEnd: string;
  state: PreviewState;
  frames: number;
  /** First and last stored preview frame times, when previews exist. */
  thumbnailStart: string | null;
  thumbnailEnd: string | null;
  /** Full-segment playback cache bytes; 0 when the segment is not cached. */
  cachedBytes: number;
}

export interface PreviewActive {
  channel: number;
  segmentStart: string;
  segmentEnd: string;
  bytesRead: number;
  expectedBytes: number | null;
  cachedBytes: number;
}

export interface PlaybackSegmentsDocument {
  intervalSeconds: number;
  active: PreviewActive | null;
  segments: PreviewSegment[];
}
