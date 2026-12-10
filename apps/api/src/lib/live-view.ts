/**
 * Live viewers announced by the dashboard before go2rtc opens its stream. The
 * NVR rejects a live RTSP SETUP while an archive download is open, so the
 * preview scheduler needs to know a viewer is arriving before go2rtc can
 * connect and list a consumer. A short TTL clears tabs that close abruptly.
 */
export class LiveViewRegistry {
  private readonly clients = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 15_000,
  ) {}

  set(id: string, active: boolean): void {
    if (active) {
      this.clients.set(id, this.now() + this.ttlMs);
    } else {
      this.clients.delete(id);
    }
    this.prune();
  }

  count(): number {
    this.prune();
    return this.clients.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [id, expiresAt] of this.clients) {
      if (expiresAt <= now) this.clients.delete(id);
    }
  }
}
