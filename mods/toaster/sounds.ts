/**
 * The notice sounds: water drips for hints, a click for undo and cleanup, a buzz for errors, as in
 * Garry's Mod. Those are Valve's; `sounds/` has public domain recordings that are close to them.
 * A message can also bring a sound file of its own.
 */
import { extname } from "@std/path";
import {
  CUE_SAMPLE_RATE,
  decodeAudio,
  registerAudioCue,
} from "@petplay/classes/environment/raylibAudioContext.ts";
import { getPetplayLogger } from "@petplay/classes/logging.ts";
import type { MessageKind } from "@petplay/classes/toasterTypes.ts";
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

function soundFor(kind: MessageKind): SoundName {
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

/** More of a sound file is not played. */
const MAX_SECONDS = 10;
/** The cues of sound files, by URL and time of change, so an edited file is read again. */
const files = new Map<string, Promise<string | null>>();

async function readFileCue(url: string, cue: string): Promise<string | null> {
  try {
    const samples = decodeAudio(await Deno.readFile(new URL(url)), extname(new URL(url).pathname));
    registerAudioCue(cue, samples.slice(0, MAX_SECONDS * CUE_SAMPLE_RATE));
    return cue;
  } catch (error) {
    getPetplayLogger(["toaster"]).warning("cannot play {url}: {error}", {
      url,
      error: String(error),
    });
    return null;
  }
}

async function fileCue(url: string): Promise<string | null> {
  if (!url.startsWith("file:")) return null;
  const changed = await Deno.stat(new URL(url)).then((info) => info.mtime?.getTime(), () => null);
  const cue = `${url}?${changed}`;
  let reading = files.get(cue);
  if (!reading) files.set(cue, reading = readFileCue(url, cue));
  return await reading;
}

/** The cue for a message: its own sound, or the kind's if it has none that can be played. */
export async function cueFor(kind: MessageKind, sound?: boolean | string): Promise<string> {
  const own = typeof sound === "string" ? await fileCue(sound).catch(() => null) : null;
  return own ?? `hud-${soundFor(kind)}`;
}
