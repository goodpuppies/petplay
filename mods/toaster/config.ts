import type { HudMessage, MessageKind } from "@petplay/classes/toasterTypes.ts";
import {
  comparePetplayLogLevel,
  type JsonlLogEntry,
  type PetplayLogLevel,
} from "@petplay/classes/logging.ts";

export const CORNERS = ["bottom-right", "bottom-left", "top-right", "top-left"] as const;
export type Corner = typeof CORNERS[number];

/** The lowest level shown; `off` shows nothing. */
export const SHOWN_LEVELS = ["off", "error", "warning", "notice", "info", "debug"] as const;
export type ShownLevel = typeof SHOWN_LEVELS[number];

export type ToasterConfig = {
  /** Messages at the edge of the view. */
  hud: boolean;
  /** Text at places in the scene. */
  spatial: boolean;
  corner: Corner;
  /** Where the stack's outer corner is, in degrees off the middle of the view: `up` for the top
   * corners, `down` for the bottom ones. */
  up: number;
  down: number;
  side: number;
  /** 0 is silent. */
  volume: number;
  size: number;
  /** How long a message stays when its sender does not say. */
  seconds: number;
  /** What the log has to say to be shown. */
  level: ShownLevel;
  /** Warnings and errors as which part has trouble (`problems.ts`), not as the log has them. */
  plainProblems: boolean;
  /** Other levels for log categories and everything under them; the longest match counts. */
  channels: Record<string, ShownLevel>;
};

export const DEFAULT_CONFIG: ToasterConfig = {
  hud: true,
  spatial: true,
  corner: "bottom-right",
  up: 8,
  down: 17,
  side: 27,
  volume: 0.6,
  size: 1,
  seconds: 6,
  level: "notice",
  plainProblems: true,
  channels: {
    // Warns about every message to an actor that just stopped, hundreds at a shutdown.
    "stageforge": "error",
    // Raw output of native libraries, where everything on stderr counts as an error.
    "petplay.stdio": "off",
  },
};

/** Up to about where the lenses end. */
export const HEIGHT_RANGE = [0, 30] as const;
export const SIDE_RANGE = [5, 40] as const;
export const SIZE_RANGE = [0.6, 1.6] as const;
export const SECONDS_RANGE = [2, 20] as const;

function clamp(value: unknown, [min, max]: readonly [number, number], fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  return options.includes(value as T) ? value as T : fallback;
}

/** A valid config from a file or a message; bad or missing fields take their defaults. */
export function sanitizeConfig(raw: unknown): ToasterConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<
    Record<keyof ToasterConfig, unknown>
  >;
  const d = DEFAULT_CONFIG;
  const channels = r.channels && typeof r.channels === "object" && !Array.isArray(r.channels)
    ? Object.fromEntries(
      Object.entries(r.channels).filter((entry): entry is [string, ShownLevel] =>
        entry[0] !== "" && SHOWN_LEVELS.includes(entry[1] as ShownLevel)
      ),
    )
    : { ...d.channels };
  return {
    hud: typeof r.hud === "boolean" ? r.hud : d.hud,
    spatial: typeof r.spatial === "boolean" ? r.spatial : d.spatial,
    corner: oneOf(r.corner, CORNERS, d.corner),
    up: clamp(r.up, HEIGHT_RANGE, d.up),
    down: clamp(r.down, HEIGHT_RANGE, d.down),
    side: clamp(r.side, SIDE_RANGE, d.side),
    volume: clamp(r.volume, [0, 1], d.volume),
    size: clamp(r.size, SIZE_RANGE, d.size),
    seconds: clamp(r.seconds, SECONDS_RANGE, d.seconds),
    level: oneOf(r.level, SHOWN_LEVELS, d.level),
    plainProblems: typeof r.plainProblems === "boolean" ? r.plainProblems : d.plainProblems,
    channels,
  };
}

/** Which height the corner uses. */
export function heightField(corner: Corner): "up" | "down" {
  return corner.startsWith("top") ? "up" : "down";
}

/** The level that applies to a log category. */
export function levelFor(category: string, config: ToasterConfig): ShownLevel {
  let best = "";
  let level = config.level;
  for (const [channel, channelLevel] of Object.entries(config.channels)) {
    if (category !== channel && !category.startsWith(`${channel}.`)) continue;
    if (channel.length <= best.length) continue;
    best = channel;
    level = channelLevel;
  }
  return level;
}

const KIND_OF_LEVEL: Partial<Record<PetplayLogLevel, MessageKind>> = {
  warning: "warning",
  error: "error",
  fatal: "error",
};

/** The log has `~` for the home folder (`logRedaction.ts`), where most mods and their sounds are. */
function withHome(sound: string): string {
  const home = (Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE"))?.replaceAll("\\", "/");
  return home ? sound.replace(/^(file:\/\/\/?)~(?=\/)/, (_, start) => start + home) : sound;
}

/** What to show for a log entry, or `null`. */
export function messageFromLog(entry: JsonlLogEntry, config: ToasterConfig): HudMessage | null {
  const level = levelFor(entry.cat, config);
  if (level === "off" || comparePetplayLogLevel(entry.lvl, level) < 0) return null;
  const text = entry.msg.split("\n")[0]!.trim();
  if (text === "") return null;
  if (entry.lvl === "notice") {
    const sound = entry.hud?.sound;
    return { ...entry.hud, ...typeof sound === "string" && { sound: withHome(sound) }, text };
  }
  // Log lines are written for the log; the category says what they are about.
  return {
    text: `[${entry.cat.replace(/^petplay\./, "")}] ${text}`,
    kind: KIND_OF_LEVEL[entry.lvl] ?? "generic",
  };
}
