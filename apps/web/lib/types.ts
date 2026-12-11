export interface DeviceHealth {
  model: string;
  firmware: string;
  deviceType: string;
}

export interface ClockHealth {
  deviceTime: string;
  serverTime: string;
  skewSeconds: number;
  ok: boolean;
}

export interface StorageHealth {
  status: string;
  capacityMb: number;
  freeMb: number;
  usedMb: number;
  workMode: string | null;
  rolling: boolean;
  ok: boolean;
}

export interface ChannelHealth {
  id: number;
  name: string;
  online: boolean;
  main?: number;
  sub?: number;
}

export interface MediaStreamHealth {
  name: string;
  producers: number;
  consumers: number;
}

/** The media plane (go2rtc) can fail independently of the NVR. */
export interface MediaHealth {
  reachable: boolean;
  checkedAt: string;
  streams?: MediaStreamHealth[];
}

/** Mirrors the `GET /api/health` contract. */
export interface HealthDocument {
  degraded: boolean;
  checkedAt: string;
  /** Set when the NVR reports a locked account; distinct from offline. */
  accountLock?: { retryAfterSeconds: number } | null;
  device: DeviceHealth | null;
  clock: ClockHealth | null;
  storage: StorageHealth | null;
  channels: ChannelHealth[];
  media?: MediaHealth | null;
  /** Seconds since the device booted; null when the status read failed. */
  uptimeSeconds?: number | null;
  /** Free device RAM in MB; null when unavailable. */
  memoryAvailableMb?: number | null;
  warnings: string[];
}

export interface SessionUser {
  name: string;
}

export interface SessionDocument {
  user: SessionUser;
  csrfToken: string;
  expiresAt: string;
}
