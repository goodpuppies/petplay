/**
 * A film camera's motion on its way to the view that films (`petplay/desktopView.ts`). The scene
 * sends where it is once per scene frame; the video's frames fall between those, so each one is
 * placed by its own time and the motion comes out even.
 */
export type CameraSample = {
  /** In the clock of `recordingNow`. */
  at: number;
  /** Changes at a cut, which nothing is blended across. */
  shot: number;
  position: readonly [number, number, number];
  quaternion: readonly [number, number, number, number];
  /** Vertical, in degrees. */
  fovYDeg: number;
};

/** The video looks this far back, so that the next sample is there already. */
export const CAMERA_DELAY_MS = 50;
const KEEP_MS = 1000;

export class CameraTrack {
  private samples: CameraSample[] = [];

  push(sample: CameraSample): void {
    this.samples.push(sample);
    while (this.samples.length > 2 && this.samples[1]!.at < sample.at - KEEP_MS) {
      this.samples.shift();
    }
  }

  /** Where the camera was at `time`; null before the first sample. */
  sample(time: number): CameraSample | null {
    const next = this.samples.findIndex(({ at }) => at > time);
    if (next === 0) return this.samples[0]!;
    if (next < 0) return this.samples.at(-1) ?? null;
    const a = this.samples[next - 1]!, b = this.samples[next]!;
    if (a.shot !== b.shot) return a;
    const t = (time - a.at) / (b.at - a.at);
    const mix = (from: number, to: number) => from + (to - from) * t;
    // They are a few milliseconds apart, so a normalized lerp is a slerp. The renderer normalizes.
    const sign = a.quaternion.reduce((sum, value, i) => sum + value * b.quaternion[i]!, 0) < 0
      ? -1
      : 1;
    return {
      at: time,
      shot: a.shot,
      position: [0, 1, 2].map((i) =>
        mix(a.position[i]!, b.position[i]!)
      ) as unknown as CameraSample["position"],
      quaternion: [0, 1, 2, 3].map((i) =>
        mix(a.quaternion[i]!, sign * b.quaternion[i]!)
      ) as unknown as CameraSample["quaternion"],
      fovYDeg: mix(a.fovYDeg, b.fovYDeg),
    };
  }
}
