/**
 * The notice sounds. Garry's Mod plays Half-Life 2's: water drips for hints, a click for undo and
 * cleanup, a buzz for errors. They are Valve's, so PetPlay does not contain them:
 *
 * - who has Garry's Mod or Half-Life 2 hears the originals, read from the game (`gameSounds.ts`);
 * - everyone else hears the ones made here, synthesized to the same pitches, loudness and timing.
 */
import { registerAudioCue } from "@petplay/classes/environment/raylibAudioContext.ts";
import type { HudMessageKind } from "@petplay/classes/hudMessageTypes.ts";
import { readGameSounds } from "./gameSounds.ts";
import { getConfig } from "./store.ts";

const RATE = 44_100;

/** Values at times in ms, with straight lines between them. */
type Curve = readonly (readonly [ms: number, value: number])[];

function at(curve: Curve, ms: number): number {
  if (ms <= curve[0]![0]) return curve[0]![1];
  for (let i = 1; i < curve.length; i++) {
    const [end, to] = curve[i]!;
    if (ms > end) continue;
    const [start, from] = curve[i - 1]!;
    return from + (to - from) * (ms - start) / (end - start);
  }
  return curve.at(-1)![1];
}

/** A sound being put together: `from` to `to` ms of a timeline that the parts share. */
class Mix {
  private readonly samples: Float32Array;

  constructor(private readonly from: number, private readonly to: number) {
    this.samples = new Float32Array(Math.round((to - from) / 1000 * RATE));
  }

  private each(value: (ms: number) => number): this {
    for (let i = 0; i < this.samples.length; i++) {
      this.samples[i]! += value(this.from + i / RATE * 1000);
    }
    return this;
  }

  /** A sine that follows a pitch and a loudness curve. */
  tone(hz: Curve | number, gain: Curve): this {
    let phase = 0;
    return this.each((ms) => {
      phase += 2 * Math.PI * (typeof hz === "number" ? hz : at(hz, ms)) / RATE;
      return Math.sin(phase) * (ms < gain[0]![0] ? 0 : at(gain, ms));
    });
  }

  /** Noise around a pitch, wider with a lower `q`. The same every run. */
  noise(hz: number, q: number, gain: Curve): this {
    const w = 2 * Math.PI * hz / RATE, alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha;
    let seed = Math.round(hz), x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    return this.each((ms) => {
      seed = (seed * 16_807) % 2_147_483_647;
      const x = seed / 1_073_741_823.5 - 1;
      const y = (alpha * (x - x2) + 2 * Math.cos(w) * y1 - (1 - alpha) * y2) / a0;
      x2 = x1, x1 = x, y2 = y1, y1 = y;
      // Back to about the loudness it had before the filter took most of it away.
      return y * Math.sqrt(q * RATE / hz / 2) * (ms < gain[0]![0] ? 0 : at(gain, ms));
    });
  }

  /** The drop hitting: an instant of noise. */
  splash(ms: number, hz: number, gain: number, length: number): this {
    return this.noise(hz, 0.7, [[ms - 0.3, 0], [ms, gain], [ms + length / 3, gain / 3], [
      ms + length,
      0,
    ]]);
  }

  /** Clipped only if it has to be, silent at both ends. */
  finish(): Float32Array {
    const peak = this.samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
    const gain = Math.min(1, 0.95 / peak);
    const last = this.to - this.from;
    return this.samples.map((s, i) => {
      const ms = i / RATE * 1000;
      return s * gain * Math.min(1, ms / 0.3, Math.max(0, last - ms) / 1);
    });
  }
}

/**
 * A drop closing over a bubble, which rings higher as it shrinks: from about 400 Hz to 1-2 kHz in a
 * tenth of a second. The four differ in how it splashes and how the ring swells.
 */
export const SOUNDS = {
  "drip1": () =>
    new Mix(12, 149)
      .splash(15, 3200, 0.3, 7)
      .splash(22.5, 4500, 0.5, 5)
      .tone([[22, 600], [26, 463], [31, 423], [46, 431], [61, 444], [76, 500], [91, 650], [
        106,
        762,
      ], [149, 1200]], [
        [22, 0],
        [22.8, 0.95],
        [26, 0.6],
        [29, 0.3],
        [36, 0.17],
        [46, 0.09],
        [56, 0.055],
        [71, 0.038],
        [86, 0.044],
        [101, 0.033],
        [111, 0.018],
        [121, 0.007],
        [149, 0],
      ])
      .finish(),
  "drip2": () =>
    new Mix(56, 217)
      .splash(58, 9000, 0.8, 4)
      .splash(72, 4850, 0.7, 7)
      .splash(98, 1200, 0.3, 9)
      .splash(115.5, 2200, 0.8, 6)
      .tone([
        [119, 380],
        [126, 431],
        [136, 490],
        [146, 568],
        [156, 654],
        [166, 781],
        [176, 921],
        [186, 1098],
        [196, 1281],
        [206, 1410],
        [217, 1490],
      ], [
        [119, 0],
        [121, 0.45],
        [126, 0.44],
        [131, 0.38],
        [141, 0.31],
        [156, 0.22],
        [166, 0.25],
        [176, 0.33],
        [183, 0.37],
        [191, 0.27],
        [196, 0.16],
        [201, 0.075],
        [211, 0.017],
        [217, 0],
      ])
      .finish(),
  "drip3": () =>
    new Mix(43, 165)
      .splash(49, 3000, 0.35, 6)
      .tone([
        [45, 330],
        [51, 369],
        [61, 428],
        [71, 530],
        [81, 646],
        [91, 786],
        [101, 888],
        [116, 974],
        [136, 1063],
        [165, 1500],
      ], [
        [45, 0],
        [47.5, 0.3],
        [50, 0.85],
        [56, 0.76],
        [71, 0.62],
        [86, 0.62],
        [95, 0.72],
        [101, 0.54],
        [106, 0.37],
        [116, 0.18],
        [126, 0.075],
        [141, 0.012],
        [165, 0],
      ])
      .finish(),
  "drip4": () =>
    new Mix(18, 180)
      .splash(20.8, 6500, 0.95, 3.5)
      .tone([
        [21, 480],
        [56, 509],
        [71, 549],
        [81, 633],
        [86, 740],
        [91, 830],
        [96, 835],
        [106, 974],
        [116, 1139],
        [126, 1300],
        [141, 1518],
        [161, 1828],
        [180, 2100],
      ], [
        [21, 0],
        [22, 0.3],
        [27, 0.14],
        [46, 0.13],
        [61, 0.1],
        [81, 0.11],
        [90, 0.22],
        [97, 0.09],
        [109, 0.15],
        [121, 0.095],
        [131, 0.054],
        [146, 0.014],
        [161, 0.004],
        [165, 0.035],
        [171, 0.022],
        [180, 0],
      ])
      .finish(),
  /** A click of 22 ms: a steady whistle between two harder knocks. */
  "click": () =>
    new Mix(0, 21.8)
      .tone(8200, [[0, 0], [0.4, 0.5], [2, 0.25], [6, 0]])
      .tone(4140, [[0, 0], [0.4, 0.3], [3, 0]])
      .tone(2433, [[0, 0], [2, 0.11], [17, 0.11], [18, 0]])
      .tone(4867, [[0, 0], [2, 0.2], [17, 0.2], [18, 0]])
      .tone(7300, [[0, 0], [2, 0.11], [17, 0.11], [18, 0]])
      .tone(4060, [[16.6, 0], [17.1, 0.75], [18, 0.55], [19.5, 0.1], [21.8, 0]])
      .finish(),
  /** A button that refuses: a knock, then a tinny mains hum that stops dead. */
  "buzz": () => {
    const knock: Curve = [[0, 0], [0.6, 1], [11, 0.8], [14, 0.15], [18, 0]];
    const hum = (gain: number): Curve => [[0, gain], [188.7, gain]];
    const mix = new Mix(0, 188.7);
    // The overtones of the mains, strongest around 4.5 and 7 kHz.
    for (let hz = 1200; hz <= 8400; hz += 240) {
      const near = Math.max(0, 1 - Math.abs(hz - 4440) / 700, 1 - Math.abs(hz - 6960) / 500);
      mix.tone(hz + 1, hum(0.012 + 0.022 * near));
    }
    return mix
      .tone(150, knock.map(([ms, v]) => [ms, v * 0.45] as const))
      .tone(287, knock.map(([ms, v]) => [ms, v * 0.45] as const))
      .noise(4300, 0.6, knock.map(([ms, v]) => [ms, v * 0.3] as const))
      .tone(120, hum(0.06))
      .tone(240, hum(0.11))
      .tone(480, hum(0.06))
      .noise(5200, 0.6, hum(0.055))
      .finish();
  },
} satisfies Record<string, () => Float32Array>;

export type SoundName = keyof typeof SOUNDS;

/** The sounds read from the game, by name. */
const fromGame = new Set<SoundName>();

export const gameSoundsFound = (): boolean => fromGame.size > 0;

/** Makes the sounds playable in this worker, and then the game's if it is installed. */
export async function registerSounds(): Promise<void> {
  for (const [name, make] of Object.entries(SOUNDS)) registerAudioCue(`hud-${name}`, make());
  for (const [name, samples] of await readGameSounds()) {
    registerAudioCue(`hud-game-${name}`, samples);
    fromGame.add(name);
  }
}

const DRIPS = ["drip1", "drip2", "drip3", "drip4"] as const;

function soundFor(kind: HudMessageKind): SoundName {
  switch (kind) {
    case "error":
    case "warning":
      return "buzz";
    case "undo":
    case "cleanup":
      return "click";
    default:
      return DRIPS[Math.floor(Math.random() * DRIPS.length)]!;
  }
}

export function cueFor(kind: HudMessageKind): string {
  const name = soundFor(kind);
  return getConfig().gameSounds && fromGame.has(name) ? `hud-game-${name}` : `hud-${name}`;
}
