/**
 * Records what PetPlay plays, for scene videos (`petplay/recording.ts`): every sound with its time,
 * loudness and direction, mixed afterwards. Unlike recording the output device this is exact, works
 * without one, and cannot pick up anything else that is playing.
 */
export type RecordedSound = {
  /** When it started and, if something stopped it early, ended: ms since the epoch. */
  at: number;
  stoppedAt: number | null;
  samples: Float32Array;
  /** 0..1, as the audio device gets it. */
  volume: number;
  /** 0 is left, 1 right. */
  pan: number;
  rate: number;
};

let sounds: RecordedSound[] | null = null;

/** The clock of recordings, the same in every process of this machine. */
export const recordingNow = (): number => performance.timeOrigin + performance.now();

export function startAudioRecording(): void {
  sounds = [];
}

export function stopAudioRecording(): RecordedSound[] {
  const recorded = sounds ?? [];
  sounds = null;
  return recorded;
}

/** Notes a sound that starts now. Returns what to call when it is stopped before its end. */
export function recordSound(sound: () => Omit<RecordedSound, "at" | "stoppedAt">): () => void {
  if (!sounds) return () => {};
  const entry: RecordedSound = { ...sound(), at: recordingNow(), stoppedAt: null };
  sounds.push(entry);
  return () => {
    entry.stoppedAt ??= recordingNow();
  };
}

/** raylib's pan law, for one side. */
const panLevel = (x: number) => 0.5 * x * (3 - x * x);

/** The sounds between `startedAt` and `seconds` later, as interleaved stereo at `sampleRate`. */
export function mixRecording(
  recorded: readonly RecordedSound[],
  startedAt: number,
  seconds: number,
  sampleRate: number,
): Float32Array {
  const frames = Math.round(seconds * sampleRate);
  const out = new Float32Array(frames * 2);
  for (const { at, stoppedAt, samples, volume, pan, rate } of recorded) {
    const first = Math.round((at - startedAt) / 1000 * sampleRate);
    const played = stoppedAt == null ? Infinity : (stoppedAt - at) / 1000 * sampleRate;
    const length = Math.min(Math.floor((samples.length - 1) / rate), played, frames - first);
    const left = volume * panLevel(1 - pan);
    const right = volume * panLevel(pan);
    for (let i = Math.max(0, -first); i < length; i++) {
      const x = i * rate;
      const j = Math.floor(x);
      const sample = samples[j]! + (samples[j + 1]! - samples[j]!) * (x - j);
      out[(first + i) * 2]! += sample * left;
      out[(first + i) * 2 + 1]! += sample * right;
    }
  }
  return out;
}
