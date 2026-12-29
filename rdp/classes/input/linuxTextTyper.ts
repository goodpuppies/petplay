/**
 * Types text on Linux, where uinput only takes keys: with the keys of the desktop's layout when
 * they can make all of it, else by pasting it (Ctrl+V), with the clipboard put back after.
 */
import { copyTextToClipboard } from "../../../classes/clipboard.ts";
import {
  hostKeyboardLayout,
  isKeyboardLocaleId,
  KEYBOARD_LOCALES,
} from "../../../classes/environment/keyboard/keyboardLocale.ts";
import { graphemes } from "../../../classes/environment/keyboard/retype.ts";
import type { KeyboardLocaleKey } from "../../../classes/environment/keyboard/types.ts";

const BACKSPACE = "K,0E,1\nK,0E,0";
const SHIFT = "2A";
const ALT_GR = "E038";
/** Accents that wait for the next letter instead of typing themselves. */
const DEAD_KEYS: Record<string, string> = { fi: "´`¨^~" };
/** The compositor's queue for a device is short: a whole sentence at once would lose keys. */
const KEY_INTERVAL_MS = 4;
/** The app reads the clipboard some time after Ctrl+V. */
const PASTE_SETTLE_MS = 400;

const TYPOGRAPHY: Record<string, string> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201c": '"',
  "\u201d": '"',
  "\u2013": "-",
  "\u2014": "-",
  "\u2026": "...",
  "\u00a0": " ",
};

type Stroke = { scan: string; with: string | null };

export function strokesFor(
  keys: Record<string, KeyboardLocaleKey>,
  deadKeys = "",
): Map<string, Stroke> {
  const strokes = new Map<string, Stroke>([[" ", { scan: "39", with: null }]]);
  const add = (char: string | undefined, stroke: Stroke) => {
    if (char?.length === 1 && !deadKeys.includes(char) && !strokes.has(char)) {
      strokes.set(char, stroke);
    }
  };
  for (const [scan, key] of Object.entries(keys)) {
    // Arrows and the like are printed with a symbol of one character, but do not type it.
    if (key.base === key.shift) continue;
    add(key.base, { scan, with: null });
    add(key.shift, { scan, with: SHIFT });
    add(key.altGr, { scan, with: ALT_GR });
  }
  return strokes;
}

/** Helper commands for each character, or null when the layout cannot type all of `text`. */
export function keyCommands(text: string, strokes: Map<string, Stroke>): string[] | null {
  const commands: string[] = [];
  for (const char of text) {
    const stroke = strokes.get(char);
    if (!stroke) return null;
    const tap = `K,${stroke.scan},1\nK,${stroke.scan},0`;
    commands.push(stroke.with ? `K,${stroke.with},1\n${tap}\nK,${stroke.with},0` : tap);
  }
  return commands;
}

/** Quotes, dashes and ellipses a keyboard has no key for, as people type them. */
export function plainTypography(text: string): string {
  return [...text].map((char) => TYPOGRAPHY[char] ?? char).join("");
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class LinuxTextTyper {
  #write: (commands: string) => void;
  #queue: Promise<void> = Promise.resolve();
  #waiting = 0;

  constructor(write: (commands: string) => void) {
    this.#write = write;
  }

  /** `over`: typed just before, and erased first. */
  type(text: string, over = ""): Promise<void> {
    return this.#enqueue(async () => {
      await this.#press(graphemes(plainTypography(over)).map(() => BACKSPACE));
      if (text !== "") await this.#type(plainTypography(text));
    });
  }

  /** Runs `press` once all text so far is typed: at once when there is none waiting. */
  afterText(press: () => void): void {
    if (this.#waiting === 0) press();
    else void this.#enqueue(() => Promise.resolve(press())).catch(() => {});
  }

  #enqueue(run: () => Promise<void>): Promise<void> {
    this.#waiting++;
    const done = this.#queue.then(run).finally(() => this.#waiting--);
    this.#queue = done.catch(() => {});
    return done;
  }

  async #type(text: string): Promise<void> {
    const layout = await hostKeyboardLayout();
    // Any other layout would type other letters than the table says.
    const commands = layout != null && isKeyboardLocaleId(layout)
      ? keyCommands(text, strokesFor(KEYBOARD_LOCALES[layout].keys, DEAD_KEYS[layout]))
      : null;
    if (commands == null) return await this.#paste(text);
    await this.#press(commands);
  }

  async #press(commands: string[]): Promise<void> {
    for (const command of commands) {
      this.#write(command);
      await wait(KEY_INTERVAL_MS);
    }
  }

  async #paste(text: string): Promise<void> {
    const before = await klipper("getClipboardContents");
    if (await klipper("setClipboardContents", text) == null && !await copyTextToClipboard(text)) {
      throw new Error("this text needs the clipboard, and there is no Klipper, wl-copy or xclip");
    }
    this.#write("K,1D,1\nK,2F,1\nK,2F,0\nK,1D,0");
    await wait(PASTE_SETTLE_MS);
    if (before) await klipper("setClipboardContents", before);
  }
}

/** KDE's clipboard, which needs no tool installed. Null without KDE. */
async function klipper(method: string, text?: string): Promise<string | null> {
  try {
    const { success, stdout } = await new Deno.Command("busctl", {
      args: [
        "--user",
        "--json=short",
        "call",
        "org.kde.klipper",
        "/klipper",
        "org.kde.klipper.klipper",
        method,
        ...(text == null ? [] : ["s", "--", text]),
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!success) return null;
    const reply = new TextDecoder().decode(stdout).trim();
    return reply === "" ? "" : String(JSON.parse(reply).data?.[0] ?? "");
  } catch {
    return null;
  }
}
