/**
 * The notice sounds: water drips for hints, a click for undo and cleanup, a buzz for errors, as in
 * Garry's Mod. Those are Valve's; `sounds/` has public domain recordings that are close to them.
 */
import { registerAudioCue } from "@petplay/classes/environment/raylibAudioContext.ts";
import type { HudMessageKind } from "@petplay/classes/hudMessageTypes.ts";
import { decodeWav } from "./wav.ts";

const DRIPS = ["drip1", "drip2", "drip3", "drip4"] as const;
export const SOUND_NAMES = [...DRIPS, "click", "buzz"] as const;
export type SoundName = typeof SOUND_NAMES[number];

export async function readSound(name: SoundName): Promise<Float32Array> {
  return decodeWav(await Deno.readFile(new URL(`./sounds/${name}.wav`, import.meta.url)));
}

/** Makes the sounds playable in this worker. */
export async function registerSounds(): Promise<void> {
  await Promise.all(
    SOUND_NAMES.map(async (name) => registerAudioCue(`hud-${name}`, await readSound(name))),
  );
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
  return `hud-${soundFor(kind)}`;
}
