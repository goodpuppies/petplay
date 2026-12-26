/**
 * The notice sounds. Garry's Mod plays Half-Life 2's: water drips for hints, a click for undo and
 * cleanup, a buzz for errors. They are Valve's, so PetPlay does not contain them:
 *
 * - `sounds/` has public domain recordings, picked and cut to be as close to them as possible;
 * - who has Garry's Mod or Half-Life 2 can hear the originals, read from the game (`gameSounds.ts`).
 */
import { registerAudioCue } from "@petplay/classes/environment/raylibAudioContext.ts";
import type { HudMessageKind } from "@petplay/classes/hudMessageTypes.ts";
import { readGameSounds } from "./gameSounds.ts";
import { getConfig } from "./store.ts";
import { decodeWav } from "./wav.ts";

const DRIPS = ["drip1", "drip2", "drip3", "drip4"] as const;
export const SOUND_NAMES = [...DRIPS, "click", "buzz"] as const;
export type SoundName = typeof SOUND_NAMES[number];

export async function readSound(name: SoundName): Promise<Float32Array> {
  return decodeWav(await Deno.readFile(new URL(`./sounds/${name}.wav`, import.meta.url)));
}

/** The sounds read from the game, by name. */
const fromGame = new Set<SoundName>();

export const gameSoundsFound = (): boolean => fromGame.size > 0;

/** Makes the sounds playable in this worker, and then the game's if it is installed. */
export async function registerSounds(): Promise<void> {
  await Promise.all(
    SOUND_NAMES.map(async (name) => registerAudioCue(`hud-${name}`, await readSound(name))),
  );
  for (const [name, samples] of await readGameSounds()) {
    registerAudioCue(`hud-game-${name}`, samples);
    fromGame.add(name);
  }
}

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
