/**
 * The notice sounds, synthesized: Garry's Mod plays Half-Life 2's water drips and button clicks,
 * which are Valve's, so these are new sounds of the same character. Nothing is sampled.
 *
 * - `generic`, `hint`: a water drip, one of four;
 * - `undo`, `cleanup`: a button's soft double blip;
 * - `warning`: a low double blip;
 * - `error`: a button's refusing buzz.
 */
import { registerAudioCue } from "@petplay/classes/environment/raylibAudioContext.ts";
import type { HudMessageKind } from "@petplay/classes/hudMessageTypes.ts";

const RATE = 44_100;
/** Peak of every sound, leaving the mixer room for a few at once. */
const PEAK = 0.5;

type Voice = (t: number) => number;

/** Mono samples of `seconds` of `voice`, faded at both ends and scaled to {@link PEAK}. */
function render(seconds: number, voice: Voice): Float32Array {
  const samples = new Float32Array(Math.round(seconds * RATE));
  let peak = 1e-6;
  for (let i = 0; i < samples.length; i++) {
    const t = i / RATE;
    const fade = Math.min(1, t / 0.001, (seconds - t) / 0.01);
    samples[i] = voice(t) * fade;
    peak = Math.max(peak, Math.abs(samples[i]!));
  }
  return samples.map((sample) => sample * PEAK / peak);
}

/**
 * A bubble closing under the surface: a sine whose pitch rises as it rings out. The phase is the
 * integral of the rising frequency.
 */
function bubble(start: number, hz: number, rise: number, decay: number): Voice {
  return (t) => {
    const s = t - start;
    if (s < 0) return 0;
    const phase = 2 * Math.PI * hz * (s + rise * s * s / 2);
    return Math.sin(phase) * Math.exp(-decay * s) * Math.min(1, s / 0.002);
  };
}

function mix(...parts: [gain: number, voice: Voice][]): Voice {
  return (t) => parts.reduce((sum, [gain, voice]) => sum + gain * voice(t), 0);
}

/** The drop hitting the water, the bubble's ring, and a smaller one after it. */
function drip(hz: number, gap: number): Float32Array {
  return render(
    0.34,
    mix(
      [0.25, bubble(0, hz * 2.7, 2, 220)],
      [1, bubble(0.012, hz, 9, 26)],
      [0.35, bubble(0.012 + gap, hz * 1.45, 11, 34)],
    ),
  );
}

/** Repeatable noise, so a sound is the same every run. */
function noise(seed: number): Voice {
  return (t) => {
    const x = Math.sin((Math.floor(t * RATE) + seed) * 12.9898) * 43758.5453;
    return 2 * (x - Math.floor(x)) - 1;
  };
}

/** A plastic button: a short click with a tone under it. */
function click(start: number, hz: number): Voice {
  const hiss = noise(hz);
  return (t) => {
    const s = t - start;
    if (s < 0) return 0;
    return 0.35 * hiss(t) * Math.exp(-900 * s) +
      (Math.sin(2 * Math.PI * hz * s) + 0.3 * Math.sin(2 * Math.PI * hz * 2 * s)) *
        Math.exp(-48 * s) * Math.min(1, s / 0.0015);
  };
}

function buzz(): Float32Array {
  const hiss = noise(7);
  return render(0.26, (t) => {
    // The first few odd harmonics of two close tones that beat against each other.
    let tone = 0;
    for (const harmonic of [1, 3, 5, 7]) {
      tone += (Math.sin(2 * Math.PI * 118 * harmonic * t) +
        Math.sin(2 * Math.PI * 125 * harmonic * t)) / harmonic;
    }
    const gate = t < 0.1 ? 1 : t < 0.125 ? 0.15 : Math.exp(-14 * (t - 0.125));
    return (tone + 0.2 * hiss(t)) * gate;
  });
}

const DRIPS = [[620, 0.085], [700, 0.07], [540, 0.1], [780, 0.06]] as const;

export const SOUNDS: Record<string, () => Float32Array> = {
  ...Object.fromEntries(DRIPS.map(([hz, gap], i) => [`hud-drip${i + 1}`, () => drip(hz, gap)])),
  "hud-blip": () => render(0.16, mix([0.7, click(0, 880)], [1, click(0.055, 1175)])),
  "hud-warning": () => render(0.24, mix([1, click(0, 440)], [1, click(0.09, 440)])),
  "hud-error": buzz,
};

/** Makes the sounds playable in this worker. */
export function registerSounds(): void {
  for (const [name, make] of Object.entries(SOUNDS)) registerAudioCue(name, make());
}

export function cueFor(kind: HudMessageKind): string {
  switch (kind) {
    case "error":
      return "hud-error";
    case "warning":
      return "hud-warning";
    case "undo":
    case "cleanup":
      return "hud-blip";
    default:
      return `hud-drip${1 + Math.floor(Math.random() * DRIPS.length)}`;
  }
}
