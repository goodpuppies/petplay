/** The pictures shown in VR: their files, and what the buttons under them do. */
import { join } from "@std/path";
import { Buffer } from "node:buffer";
import { PNG } from "pngjs";
import { shrinkFrame } from "@petplay/classes/watchWindow.ts";

/** A picture's longest side in VR; copied and saved ones keep their full size. */
const SHOWN_SIDE = 1280;

export type Pixels = { data: Uint8Array; width: number; height: number };

export function encodePng({ data, width, height }: Pixels, fast = false): Uint8Array<ArrayBuffer> {
  const png = new PNG({ width, height });
  png.data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  // A game's picture takes seconds to compress well.
  return new Uint8Array(PNG.sync.write(png, fast ? { deflateLevel: 1, filterType: 1 } : {}));
}

/** Writes the small copy of a picture that VR shows. */
export async function writeShown(pixels: Pixels, path: string): Promise<void> {
  await Deno.writeFile(path, encodePng(shrinkTo(pixels, SHOWN_SIDE), true));
}

/** A smaller copy, for while its exposure is being changed. */
export function shrinkTo({ data, width, height }: Pixels, side: number): Pixels {
  const scale = Math.min(1, side / Math.max(width, height));
  const { pixels, ...size } = shrinkFrame(
    { pixels: data, width, height },
    Math.max(1, Math.round(width * scale)),
  );
  return { ...size, data: pixels };
}

export const readPng = async (path: string): Promise<Pixels> =>
  PNG.sync.read(Buffer.from(await Deno.readFile(path)));

/** The user's folder for pictures. */
async function picturesFolder(): Promise<string> {
  if (Deno.build.os === "linux") {
    try {
      const { stdout } = await new Deno.Command("xdg-user-dir", {
        args: ["PICTURES"],
        stderr: "null",
      })
        .output();
      const path = new TextDecoder().decode(stdout).trim();
      if (path && path !== Deno.env.get("HOME")) return path;
    } catch {
      // Not installed.
    }
  }
  return join(
    Deno.env.get(Deno.build.os === "windows" ? "USERPROFILE" : "HOME") ?? ".",
    "Pictures",
  );
}

export function pictureName(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const day = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join("-");
  const time = [two(date.getHours()), two(date.getMinutes()), two(date.getSeconds())].join(".");
  return `PetPlay ${day} ${time}`;
}

/** Copies the picture to the user's pictures, never over another one. Its new path. */
export async function savePicture(path: string, taken: Date, folder?: string): Promise<string> {
  const into = join(folder ?? await picturesFolder(), "PetPlay");
  await Deno.mkdir(into, { recursive: true });
  const data = await Deno.readFile(path);
  for (let count = 1;; count++) {
    const to = join(into, `${pictureName(taken)}${count > 1 ? ` (${count})` : ""}.png`);
    try {
      await Deno.writeFile(to, data, { createNew: true });
      return to;
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
  }
}

/** Opens a web link in the desktop's browser. */
export async function openLink(link: string): Promise<boolean> {
  const [command, ...args] = Deno.build.os === "windows"
    ? ["rundll32", "url.dll,FileProtocolHandler", link]
    : [Deno.build.os === "darwin" ? "open" : "xdg-open", link];
  try {
    const child = new Deno.Command(command!, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    })
      .spawn();
    child.unref();
    // It may stay as long as the browser; one that fails does so at once.
    const ended = child.status.then(({ success }) => success);
    return await Promise.race([ended, new Promise<true>((done) => setTimeout(done, 1500, true))]);
  } catch {
    return false;
  }
}
