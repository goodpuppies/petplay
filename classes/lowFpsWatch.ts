/**
 * Decides when a frame rate is worth telling the user about: low for several samples in a row, not
 * a single hitch, and not again and again while it stays around the limit.
 */
const LOW = 0.7;
const FINE = 0.9;
const SAMPLES = 5;
const QUIET_MS = 120_000;

export class LowFpsWatch {
  private lowSamples = 0;
  private fineSamples = 0;
  private low = false;
  private reportedAt = -Infinity;

  /** One reading, about once a second. Returns what to report, if anything. */
  sample(fps: number, nominal: number, now: number): "low" | "recovered" | null {
    if (!(fps > 0) || !(nominal > 0)) return null;
    this.lowSamples = fps < nominal * LOW ? this.lowSamples + 1 : 0;
    this.fineSamples = fps >= nominal * FINE ? this.fineSamples + 1 : 0;
    if (!this.low && this.lowSamples >= SAMPLES && now - this.reportedAt >= QUIET_MS) {
      this.low = true;
      this.reportedAt = now;
      return "low";
    }
    if (this.low && this.fineSamples >= SAMPLES) {
      this.low = false;
      return "recovered";
    }
    return null;
  }
}
