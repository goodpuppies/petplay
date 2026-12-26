/**
 * The notice sounds: water bubbles for hints, a blip for undo and cleanup, a buzzer for errors, as in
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
import {
  MESSAGE_SOUNDS,
  type MessageKind,
  type MessageSound,
  type MessageSoundName,
} from "@petplay/classes/toasterTypes.ts";
import { decodeWav } from "./wav.ts";

const BUBBLES = ["bubble", "bubble2", "bubble3", "bubble4"] as const;

export async function readSound(name: MessageSoundName): Promise<Float32Array> {
  return decodeWav(await Deno.readFile(new URL(`./sounds/${name}.wav`, import.meta.url)));
}

let registered: Promise<unknown> = Promise.resolve();

/** Makes the sounds playable in this worker. */
export function registerSounds(): void {
  registered = Promise.allSettled(
    MESSAGE_SOUNDS.map(async (name) => registerAudioCue(`hud-${name}`, await readSound(name))),
  );
}

function soundFor(kind: MessageKind): MessageSoundName {
  switch (kind) {
    case "error":
    case "warning":
      return "buzzer";
    case "undo":
    case "cleanup":
      return "blip";
    default:
      return BUBBLES[Math.floor(Math.random() * BUBBLES.length)]!;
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

/** The cue for a message: the sound it asks for, or the kind's if that cannot be played. */
export async function cueFor(kind: MessageKind, sound?: MessageSound): Promise<string> {
  const own = typeof sound === "string" ? await fileCue(sound).catch(() => null) : null;
  if (own) return own;
  await registered;
  return `hud-${MESSAGE_SOUNDS.find((name) => name === sound) ?? soundFor(kind)}`;
}
