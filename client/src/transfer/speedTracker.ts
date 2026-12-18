interface Sample {
  ts: number;
  bytes: number;
}

/**
 * Computes rolling-window transfer speed (bytes/sec) and ETA from actual
 * transferred bytes over a recent sliding time window, avoiding misleading
 * estimates during connection setup or paused periods.
 */
export class RollingSpeedTracker {
  private samples: Sample[] = [];
  private activeSince: number | null = null;

  constructor(private readonly windowMs = 2500) {}

  reset(): void {
    this.samples = [];
    this.activeSince = null;
  }

  record(deltaBytes: number, now = Date.now()): void {
    if (deltaBytes <= 0) return;
    if (this.activeSince === null) {
      this.activeSince = now;
    }
    this.samples.push({ ts: now, bytes: deltaBytes });
    this.prune(now);
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.samples.length > 0 && (this.samples[0]?.ts ?? 0) < cutoff) {
      this.samples.shift();
    }
  }

  getBytesPerSecond(now = Date.now()): number {
    this.prune(now);
    if (this.samples.length === 0 || this.activeSince === null) {
      return 0;
    }
    let totalBytes = 0;
    for (const s of this.samples) {
      totalBytes += s.bytes;
    }
    const oldestTs = this.samples[0]?.ts ?? now;
    // Use at least 500ms denominator to prevent unrealistic spikes on the very first chunk.
    const spanMs = Math.max(500, Math.min(this.windowMs, now - Math.min(oldestTs, this.activeSince)));
    return (totalBytes * 1000) / spanMs;
  }

  getEtaSeconds(remainingBytes: number, now = Date.now()): number | null {
    if (remainingBytes <= 0) return 0;
    const bps = this.getBytesPerSecond(now);
    if (bps <= 1024) return null;
    return Math.ceil(remainingBytes / bps);
  }
}
