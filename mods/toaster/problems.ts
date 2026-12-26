/**
 * Warnings and errors from the log in plain words: which part of PetPlay has trouble, not the line a
 * developer wrote about it. Each part speaks up once, again only if it gets worse or does not stop,
 * and many at once are one notice. The log has the details.
 */
import type { HudMessage } from "@petplay/classes/toasterTypes.ts";
import {
  comparePetplayLogLevel,
  type JsonlLogEntry,
  type PetplayLogLevel,
} from "@petplay/classes/logging.ts";
import { levelFor, type ToasterConfig } from "./config.ts";

/** How bad it is; worse is higher. */
const HICCUP = 1, ERROR = 2, DOWN = 3;
type Problem = { part: string; rank: number; what: string };

/** Parts by the names of their actors and log categories, lower case without `_`. */
const PARTS: Record<string, readonly string[]> = {
  "The VR scene": ["webxr"],
  "The VR picture": ["overlay", "overlayrenderer"],
  "The Settings window": ["settingsui"],
  "The wrist menu": ["chromeui", "wristmenu"],
  "Desktop screens": [
    "displayoverlayhost",
    "desktopsource",
    "desktopinput",
    "screenstreamer",
    "localwindowoverlay",
  ],
  "The desktop view": ["desktopview"],
  "The SteamVR connection": ["openvr", "supervisor", "hmd", "hmdpositionactor"],
  "The VRChat link": [
    "vrchatlink",
    "vrchatpresence",
    "vrchatdepth",
    "origin",
    "cameraorigin",
  ],
  "Connecting to other people": [
    "peers",
    "instancemanager",
    "displayshare",
    "displayreplica",
    "remotemedia",
    "householddesktops",
  ],
  "The mod system": ["mods", "modmanager", "modhost"],
};
const PART_OF = new Map(
  Object.entries(PARTS).flatMap(([part, names]) => names.map((name) => [name, part] as const)),
);
const SOME_PART = "Some part of PetPlay";

function partNamed(name: string): string | undefined {
  return PART_OF.get(name.replaceAll("_", "").toLowerCase());
}

/** The part a line is about if it says so, else the one that logged it. */
function partOf({ cat, msg }: JsonlLogEntry): string {
  const about = /^(\w+) actor /.exec(msg)?.[1] ?? (/^SteamVR /.test(msg) ? "openvr" : null);
  for (const name of [...(about ? [about] : []), ...cat.split(".").reverse()]) {
    const part = partNamed(name);
    if (part) return part;
  }
  return SOME_PART;
}

function modIn(entry: JsonlLogEntry): string | null {
  return /^petplay\.mods\.([\w-]+)/.exec(entry.cat)?.[1] ??
    (entry.cat === "petplay.mods" ? /^mod ([\w-]+)/.exec(entry.msg)?.[1] : null) ??
    /^mod worker \S*\/mods\/([\w-]+)\//.exec(entry.msg)?.[1] ?? null;
}

/** What a warning or an error in the log means for the user, or `null` for nothing. */
export function problemFrom(entry: JsonlLogEntry): Problem | null {
  if (comparePetplayLogLevel(entry.lvl, "warning") < 0) return null;
  if (entry.cat.startsWith("stageforge")) {
    const died = /^actor (\w+)@\S* died/.exec(entry.msg);
    if (died) {
      return { part: partNamed(died[1]!) ?? SOME_PART, rank: DOWN, what: "stopped working" };
    }
    const thrown = /^(?:uncaught error|unhandled rejection) in actor (\w+)/.exec(entry.msg);
    if (thrown) return { part: partNamed(thrown[1]!) ?? SOME_PART, rank: ERROR, what: ERROR_WHAT };
    // The rest is about messages between actors; who sent one hears of it and logs what matters.
    return null;
  }
  const mod = modIn(entry);
  const part = mod ? `The mod ${mod}` : partOf(entry);
  if (comparePetplayLogLevel(entry.lvl, "error") < 0) {
    return { part, rank: HICCUP, what: "had a hiccup" };
  }
  if (/failed to start/.test(entry.msg)) return { part, rank: DOWN, what: "did not start" };
  if (/stopped unexpectedly/.test(entry.msg)) return { part, rank: DOWN, what: "stopped working" };
  return { part, rank: ERROR, what: ERROR_WHAT };
}

const ERROR_WHAT = "ran into an error";
/** Trouble that goes on this long after its notice is worth a second one. */
const AGAIN_MS = 60_000;
/** A part that was fine this long starts over. */
const FORGET_MS = 10 * 60_000;
/** More parts than this at once share a notice: something bigger happened. */
const MAX_AT_ONCE = 2;

/**
 * A part that went away may be PetPlay stopping, which the log can say just after. Waiting this
 * long before a notice tells the two apart.
 */
const HOLD_MS = 1_000;

/** PetPlay or SteamVR is closing (true), or SteamVR is back (false); `null` for other lines. */
export function closingFrom({ cat, msg }: JsonlLogEntry): boolean | null {
  if (cat === "petplay.host" && /; shutting down$/.test(msg)) return true;
  if (cat === "petplay.openvr" && /^OpenVR runtime is exiting/.test(msg)) return true;
  if (cat === "petplay.main.supervisor" && /attaching OpenVR actors$/.test(msg)) return false;
  return null;
}

type Told = { rank: number; toldAt: number; seenAt: number; again: boolean };

export class Problems {
  private readonly told = new Map<string, Told>();
  private readonly pending = new Map<string, Problem>();
  private pendingSince: number | null = null;
  private closing = false;

  /** Follows whether PetPlay is closing: its parts stopping then is no problem. */
  follow(entry: JsonlLogEntry): void {
    const closing = closingFrom(entry);
    if (closing == null) return;
    this.closing = closing;
    if (closing) this.pending.clear();
  }

  /** {@link take}, once what is new has waited long enough to know that PetPlay is not closing. */
  takeSettled(now: number): HudMessage[] {
    if (this.pending.size === 0) {
      this.pendingSince = null;
      return [];
    }
    this.pendingSince ??= now;
    if (now - this.pendingSince < HOLD_MS) return [];
    this.pendingSince = null;
    return this.take(now);
  }

  /** Notes a log entry. Whether it was a warning or worse, so there is nothing else to show. */
  add(entry: JsonlLogEntry, config: ToasterConfig): boolean {
    if (comparePetplayLogLevel(entry.lvl, "warning") < 0) return false;
    const problem = problemFrom(entry);
    if (!problem || this.closing) return true;
    const lvl: PetplayLogLevel = problem.rank === HICCUP ? "warning" : "error";
    const level = levelFor(entry.cat, config);
    if (level === "off" || comparePetplayLogLevel(lvl, level) < 0) return true;
    const other = this.pending.get(problem.part);
    if (!other || other.rank < problem.rank) this.pending.set(problem.part, problem);
    return true;
  }

  /** The notices for what was added since the last call. */
  take(now: number): HudMessage[] {
    const news: { problem: Problem; again: boolean }[] = [];
    for (const problem of this.pending.values()) {
      const told = this.told.get(problem.part);
      if (!told || now - told.seenAt > FORGET_MS || problem.rank > told.rank) {
        this.told.set(problem.part, { rank: problem.rank, toldAt: now, seenAt: now, again: false });
        news.push({ problem, again: false });
        continue;
      }
      told.seenAt = now;
      if (problem.rank >= ERROR && !told.again && now - told.toldAt >= AGAIN_MS) {
        told.again = true;
        news.push({ problem, again: true });
      }
    }
    this.pending.clear();
    if (news.length > MAX_AT_ONCE) {
      const bad = news.some(({ problem }) => problem.rank >= ERROR);
      return [
        notice(
          "several",
          bad,
          `Several parts of PetPlay ${bad ? "ran into errors" : "had a hiccup"}`,
        ),
      ];
    }
    return news.map(({ problem: { part, rank, what }, again }) =>
      notice(
        part,
        rank >= ERROR,
        again ? `${part} failed again. You can send logs in Settings → Install` : `${part} ${what}`,
      )
    );
  }
}

/** Only errors make a sound: a hiccup is usually over by the time it is read. */
function notice(id: string, bad: boolean, text: string): HudMessage {
  return {
    id: `problem-${id}`,
    text,
    ...(bad ? { kind: "error", seconds: 8 } : { kind: "warning", sound: false }),
  };
}
