/**
 * Validation helpers for the safe write surface. Every helper throws a
 * `ValidationError`, which the API maps to a `400` response. Ranges mirror the
 * reference NVR.
 */

export class ValidationError extends Error {
  readonly code = 'write_invalid';

  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/** Resolutions the reference NVR accepts for main/sub stream encodes. */
export const ALLOWED_RESOLUTIONS = [
  { width: 2560, height: 1440 },
  { width: 1920, height: 1080 },
  { width: 1280, height: 720 },
  { width: 640, height: 480 },
] as const;

export const MIN_BITRATE_KBPS = 32;
export const MAX_BITRATE_KBPS = 8192;
export const MIN_FRAME_RATE = 1;
export const MAX_FRAME_RATE = 25;
export const MAX_CHANNEL_NAME_LENGTH = 64;

export interface StreamParamsInput {
  width: number;
  height: number;
  bitrateKbps: number;
  frameRate: number;
}

export function validateChannelName(value: unknown): string {
  if (typeof value !== 'string') throw new ValidationError('Channel name must be text.');
  const name = value.trim();
  if (name.length === 0) throw new ValidationError('Channel name cannot be empty.');
  if (name.length > MAX_CHANNEL_NAME_LENGTH) {
    throw new ValidationError(
      `Channel name must be ${MAX_CHANNEL_NAME_LENGTH} characters or less.`,
    );
  }
  // Device XML cannot carry control characters; reject them rather than let
  // the serializer produce a document the firmware will reject.
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      throw new ValidationError('Channel name cannot contain control characters.');
    }
  }
  return name;
}

export function validateStreamParams(input: unknown): StreamParamsInput {
  if (!isRecord(input)) throw new ValidationError('Stream parameters are required.');
  const width = integer(input.width, 'Width');
  const height = integer(input.height, 'Height');
  const bitrateKbps = integer(input.bitrateKbps, 'Bitrate');
  const frameRate = integer(input.frameRate, 'Frame rate');

  if (!ALLOWED_RESOLUTIONS.some((entry) => entry.width === width && entry.height === height)) {
    throw new ValidationError(
      `Resolution ${width}×${height} is not supported. Use 2560×1440, 1920×1080, 1280×720, or 640×480.`,
    );
  }
  if (bitrateKbps < MIN_BITRATE_KBPS || bitrateKbps > MAX_BITRATE_KBPS) {
    throw new ValidationError(
      `Bitrate must be between ${MIN_BITRATE_KBPS} and ${MAX_BITRATE_KBPS} kbps.`,
    );
  }
  if (frameRate < MIN_FRAME_RATE || frameRate > MAX_FRAME_RATE) {
    throw new ValidationError(
      `Frame rate must be between ${MIN_FRAME_RATE} and ${MAX_FRAME_RATE} fps.`,
    );
  }

  return { width, height, bitrateKbps, frameRate };
}

export interface PointInput {
  x: number;
  y: number;
}

/** Validate a polygon/line against the device's reported coordinate scale. */
export function validatePoints(
  input: unknown,
  options: { min: number; max: number; scaleWidth: number; scaleHeight: number; label: string },
): PointInput[] {
  if (!Array.isArray(input)) throw new ValidationError(`${options.label} points are required.`);
  if (input.length < options.min || input.length > options.max) {
    throw new ValidationError(
      `${options.label} needs between ${options.min} and ${options.max} points.`,
    );
  }

  return input.map((entry, index) => {
    if (!isRecord(entry))
      throw new ValidationError(`${options.label} point ${index + 1} is invalid.`);
    const x = numeric(entry.x, `${options.label} point ${index + 1} x`);
    const y = numeric(entry.y, `${options.label} point ${index + 1} y`);
    if (x < 0 || x > options.scaleWidth || y < 0 || y > options.scaleHeight) {
      throw new ValidationError(
        `${options.label} point ${index + 1} is outside the ${options.scaleWidth}×${options.scaleHeight} frame.`,
      );
    }
    return { x: Math.round(x), y: Math.round(y) };
  });
}

export function validateClockTime(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value)) {
    throw new ValidationError(`${label} must use HH:MM:SS (24-hour) format.`);
  }
  return value;
}

export function validateGridMap(value: unknown, rows: number, columns: number): string {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]+$/.test(value)) {
    throw new ValidationError('The motion grid map must be a hexadecimal string.');
  }
  const expected = rows * Math.ceil(columns / 4);
  if (value.length !== expected) {
    throw new ValidationError(
      `The motion grid map must be ${expected} hex characters for a ${rows}×${columns} grid.`,
    );
  }
  return value.toLowerCase();
}

export function validateSensitivity(value: unknown, min = 1, max = 100): number {
  const parsed = integer(value, 'Sensitivity');
  if (parsed < min || parsed > max) {
    throw new ValidationError(`Sensitivity must be between ${min} and ${max}.`);
  }
  return parsed;
}

export function validateScale(value: unknown): { width: number; height: number } {
  if (!isRecord(value)) throw new ValidationError('A coordinate scale is required.');
  const width = integer(value.width, 'Scale width');
  const height = integer(value.height, 'Scale height');
  if (width < 2 || height < 2 || width > 100_000 || height > 100_000) {
    throw new ValidationError('The coordinate scale is not usable.');
  }
  return { width, height };
}

export function validateOverlayText(value: unknown, maxLength = 44): string {
  if (typeof value !== 'string') throw new ValidationError('Overlay text must be text.');
  if (value.length > maxLength) {
    throw new ValidationError(`Overlay text must be ${maxLength} characters or less.`);
  }
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      throw new ValidationError('Overlay text cannot contain control characters.');
    }
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integer(value: unknown, label: string): number {
  const parsed = numeric(value, label);
  if (!Number.isInteger(parsed)) throw new ValidationError(`${label} must be a whole number.`);
  return parsed;
}

function numeric(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(`${label} must be a number.`);
  }
  return value;
}
