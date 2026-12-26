import { dirname, join } from "@std/path";
import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { showHudMessage, showSpatialMessage } from "@petplay/classes/toaster.ts";
import type { HudMessage, SpatialMessage } from "@petplay/classes/toasterTypes.ts";
import {
  getPetplayLogger,
  initLogging,
  type JsonlLogEntry,
  LOG_JSONL_PATH_ENV,
} from "@petplay/classes/logging.ts";
import { getSettingsPath } from "@petplay/classes/settings.ts";
import { deliverConfig } from "./channel.ts";
import { messageFromLog, sanitizeConfig, type ToasterConfig } from "./config.ts";
import { LogTail } from "./logTail.ts";
import { Problems } from "./problems.ts";

initLogging({ actor: "toaster" });
const log = getPetplayLogger(["toaster"]);

const POLL_MS = 200;
/** A burst of log lines shows its first few; the rest are in the log. */
const MAX_PER_POLL = 6;
const MAX_CHANNELS = 200;

// Beside PetPlay's own settings, so a test server with scratch settings gets scratch ones here too.
const configPath = join(dirname(getSettingsPath()), "toaster.json");

function loadConfig(): ToasterConfig {
  try {
    return sanitizeConfig(JSON.parse(Deno.readTextFileSync(configPath)));
  } catch {
    return sanitizeConfig(null);
  }
}

export type ToasterStatus = {
  config: ToasterConfig;
  /** Log categories seen since the mod started or named in the config, by name. */
  channels: string[];
  /** Whether PetPlay writes the log this follows (`PETPLAY_LOG_JSONL=0` turns it off). */
  followingLog: boolean;
};

const state = actorState({ name: "toaster", config: loadConfig() });

const logPath = Deno.env.get(LOG_JSONL_PATH_ENV);
const tail = logPath ? new LogTail(logPath) : null;
// Finds the end of the log now, so what is logged before the first poll is not missed.
tail?.read();
const seen = new Set<string>();
const problems = new Problems();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function status(): ToasterStatus {
  return {
    config: state.config,
    channels: [...new Set([...seen, ...Object.keys(state.config.channels)])].sort(),
    followingLog: tail != null,
  };
}

function save(): void {
  saveTimer = null;
  try {
    Deno.mkdirSync(dirname(configPath), { recursive: true });
    Deno.writeTextFileSync(configPath, JSON.stringify(state.config, null, 2));
  } catch (error) {
    log.warning("settings not saved: {error}", { error: String(error) });
  }
}

function setConfig(config: ToasterConfig): ToasterStatus {
  state.config = config;
  if (saveTimer != null) clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 200);
  void deliverConfig(config);
  return status();
}

function followLog(): void {
  let sent = 0;
  for (const line of tail?.read() ?? []) {
    let entry: JsonlLogEntry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry.cat !== "string" || typeof entry.msg !== "string") continue;
    if (seen.size < MAX_CHANNELS) seen.add(entry.cat);
    // This actor's own problems would be read back here and shown again.
    if (entry.cat === "petplay.toaster") continue;
    problems.follow(entry);
    if (state.config.plainProblems && problems.add(entry, state.config)) continue;
    const message = messageFromLog(entry, state.config);
    if (message && ++sent <= MAX_PER_POLL) void showHudMessage(message);
  }
  for (const message of problems.takeSettled(performance.now())) void showHudMessage(message);
}

const poll = setInterval(followLog, POLL_MS);

new PostMan(
  state,
  {
    __INIT__: () => {},
    GETSTATE: () => status(),
    UPDATECONFIG: (patch: Partial<ToasterConfig> | null) =>
      setConfig(sanitizeConfig({ ...state.config, ...(patch ?? {}) })),
    /** For scripts over the control plane; actors use `classes/toaster.ts`. */
    SHOW: (message: HudMessage) => showHudMessage(message),
    SHOWSPATIAL: (message: SpatialMessage) => showSpatialMessage(message),
    __SHUTDOWN__: () => {
      clearInterval(poll);
      if (saveTimer != null) {
        clearTimeout(saveTimer);
        save();
      }
    },
  } as const,
);
