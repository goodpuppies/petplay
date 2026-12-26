/**
 * Reads the notice sounds from the player's own Garry's Mod or Half-Life 2. They are in a VPK, the
 * Source engine's archive: `*_dir.vpk` lists the files, `*_000.vpk` and on hold them.
 */
import { join } from "@std/path";
import type { SoundName } from "./sounds.ts";

const RATE = 44_100;

const FILES: Record<string, SoundName> = {
  "sound/ambient/water/drip1.wav": "drip1",
  "sound/ambient/water/drip2.wav": "drip2",
  "sound/ambient/water/drip3.wav": "drip3",
  "sound/ambient/water/drip4.wav": "drip4",
  "sound/buttons/button15.wav": "click",
  "sound/buttons/button10.wav": "buzz",
};

/** In a Steam library, where the archive with these sounds is. */
const ARCHIVES = [
  "steamapps/common/GarrysMod/sourceengine/hl2_sound_misc_dir.vpk",
  "steamapps/common/Half-Life 2/hl2/hl2_sound_misc_dir.vpk",
];

function steamRoots(): string[] {
  const override = Deno.env.get("PETPLAY_STEAM_ROOT");
  if (override) return [override];
  if (Deno.build.os === "windows") {
    return [join(Deno.env.get("ProgramFiles(x86)") ?? "C:\\Program Files (x86)", "Steam")];
  }
  const home = Deno.env.get("HOME");
  if (!home) return [];
  return [
    join(home, ".local/share/Steam"),
    join(home, ".steam/steam"),
    join(home, ".var/app/com.valvesoftware.Steam/.local/share/Steam"),
  ];
}

/** The library folders in Steam's `libraryfolders.vdf`. */
export function parseLibraryFolders(vdf: string): string[] {
  return [...vdf.matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/g)]
    .map((match) => match[1]!.replace(/\\(.)/g, "$1"));
}

type VpkEntry = { preload: Uint8Array; archive: number; offset: number; length: number };

const IN_DIRECTORY_FILE = 0x7fff;

/** The wanted files of a VPK directory (version 1 or 2). */
export function parseVpk(
  bytes: Uint8Array,
  wanted: (path: string) => boolean,
): { entries: Map<string, VpkEntry>; dataStart: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x55aa1234) throw new Error("not a VPK directory");
  const version = view.getUint32(4, true);
  if (version !== 1 && version !== 2) throw new Error(`VPK version ${version}`);
  let at = version === 2 ? 28 : 12;
  const dataStart = at + view.getUint32(8, true);
  const decoder = new TextDecoder();
  const string = () => {
    const end = bytes.indexOf(0, at);
    if (end < 0) throw new Error("VPK directory is cut short");
    const value = decoder.decode(bytes.subarray(at, end));
    at = end + 1;
    return value;
  };
  const entries = new Map<string, VpkEntry>();
  for (let ext = string(); ext !== ""; ext = string()) {
    for (let dir = string(); dir !== ""; dir = string()) {
      for (let name = string(); name !== ""; name = string()) {
        const preloadLength = view.getUint16(at + 4, true);
        const entry = {
          preload: bytes.slice(at + 18, at + 18 + preloadLength),
          archive: view.getUint16(at + 6, true),
          offset: view.getUint32(at + 8, true),
          length: view.getUint32(at + 12, true),
        };
        at += 18 + preloadLength;
        const path = `${dir}/${name}.${ext}`.toLowerCase();
        if (wanted(path)) entries.set(path, entry);
      }
    }
  }
  return { entries, dataStart };
}

async function readAt(path: string, offset: number, length: number): Promise<Uint8Array> {
  using file = await Deno.open(path);
  await file.seek(offset, Deno.SeekMode.Start);
  const bytes = new Uint8Array(length);
  for (let read = 0; read < length;) {
    const n = await file.read(bytes.subarray(read));
    if (n === null) throw new Error(`${path} is cut short`);
    read += n;
  }
  return bytes;
}

/** An 8 or 16-bit PCM WAV as mono at the rate the audio cues have. */
export function decodeWav(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let channels = 0, rate = 0, bits = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") {
      if (view.getUint16(body, true) !== 1) throw new Error("WAV is not PCM");
      channels = view.getUint16(body + 2, true);
      rate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (id === "data") {
      if (channels === 0 || (bits !== 8 && bits !== 16)) throw new Error(`WAV has ${bits} bits`);
      const step = bits / 8;
      const frames = Math.floor(Math.min(size, bytes.length - body) / (channels * step));
      const frame = (i: number) => {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
          const p = body + (Math.min(i, frames - 1) * channels + c) * step;
          sum += bits === 8 ? (view.getUint8(p) - 128) / 128 : view.getInt16(p, true) / 32_768;
        }
        return sum / channels;
      };
      return Float32Array.from({ length: Math.floor(frames * RATE / rate) }, (_, i) => {
        const x = i * rate / RATE;
        const from = Math.floor(x);
        return frame(from) + (frame(from + 1) - frame(from)) * (x - from);
      });
    }
    at = body + size + size % 2;
  }
  throw new Error("WAV has no samples");
}

/** The sounds of the first game found that has them all; none if there is no such game. */
export async function readGameSounds(): Promise<Map<SoundName, Float32Array>> {
  const libraries = new Set<string>();
  for (const root of steamRoots()) {
    libraries.add(root);
    try {
      const vdf = await Deno.readTextFile(join(root, "steamapps/libraryfolders.vdf"));
      for (const folder of parseLibraryFolders(vdf)) libraries.add(folder);
    } catch {
      // No Steam there.
    }
  }
  for (const library of libraries) {
    for (const archive of ARCHIVES) {
      try {
        const path = join(library, archive);
        const { entries, dataStart } = parseVpk(await Deno.readFile(path), (file) => file in FILES);
        const sounds = new Map<SoundName, Float32Array>();
        for (const [file, name] of Object.entries(FILES)) {
          const entry = entries.get(file);
          if (!entry) throw new Error(`${file} is missing`);
          const rest = entry.archive === IN_DIRECTORY_FILE
            ? await readAt(path, dataStart + entry.offset, entry.length)
            : await readAt(
              path.replace(/dir\.vpk$/, `${String(entry.archive).padStart(3, "0")}.vpk`),
              entry.offset,
              entry.length,
            );
          const wav = new Uint8Array(entry.preload.length + rest.length);
          wav.set(entry.preload);
          wav.set(rest, entry.preload.length);
          sounds.set(name, decodeWav(wav));
        }
        return sounds;
      } catch {
        // Not installed there, or not as expected: the next place, or the synthesized sounds.
      }
    }
  }
  return new Map();
}
