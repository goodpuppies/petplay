import { dirname, join } from "@std/path";
import { type ActorId, actorState, PostMan, System } from "@petplay/submodules/stageforge/mod.ts";
import { configDir } from "@petplay/classes/appPaths.ts";
import { getPetplayLogger, initLogging } from "@petplay/classes/logging.ts";
import { OVERLAY_TINT_ACTORS, type OverlayTint } from "@petplay/classes/overlayTint.ts";
import {
  type Ambient,
  type AmbientConfig,
  measure,
  sanitizeConfig,
  tintFor,
  TintEasing,
} from "./ambient.ts";
import { X11Sampler } from "./x11Sampler.ts";

initLogging({ actor: "ambientBrightness" });
const log = getPetplayLogger(["ambientBrightness"]);

const SAMPLE_MS = 1000;
/** From asking for the picture to reading it (`x11Sampler.ts`). */
const READ_DELAY_MS = 100;
const STEP_MS = 100;
/** Finds new overlay actors and the running game, and renews the tint (`OVERLAY_TINT_HOLD_MS`). */
const REFRESH_MS = 4000;

const configPath = join(configDir(), "ambient-brightness.json");

function loadConfig(): AmbientConfig {
  try {
    return sanitizeConfig(JSON.parse(Deno.readTextFileSync(configPath)));
  } catch {
    return sanitizeConfig(null);
  }
}

export type AmbientStatus = {
  config: AmbientConfig;
  /** The game's measured level, or null when nothing is measured. */
  level: number | null;
  tint: OverlayTint;
  /** Why there is nothing to follow. */
  problem: string | null;
};

const state = actorState({
  name: "ambient_brightness",
  config: loadConfig(),
  ambient: null as Ambient | null,
  scenePid: 0,
  problem: null as string | null,
});

const easing = new TintEasing();
let owners: ActorId[] = [];
let sampler: X11Sampler | null = null;
let samplerFailed = false;
let refreshing = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let lastStep = performance.now();
const timers: ReturnType<typeof setInterval>[] = [];

function status(): AmbientStatus {
  return {
    config: state.config,
    level: state.ambient?.level ?? null,
    tint: easing.current,
    problem: state.problem,
  };
}

function send(tint: OverlayTint): void {
  for (const target of owners) {
    PostMan.PostMessage({ target, type: "SETOVERLAYTINT", payload: tint });
  }
}

/** Every running actor called `name`: streamed desktops have one overlay process each. */
async function actorsNamed(name: string): Promise<ActorId[]> {
  return await PostMan.PostMessage({ target: System, type: "FIND", payload: name }, true) as ActorId[];
}

async function refresh(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    owners = (await Promise.all(OVERLAY_TINT_ACTORS.map(actorsNamed))).flat();
    const renderer = (await actorsNamed("overlay_renderer")).at(-1);
    state.scenePid = renderer
      ? await PostMan.PostMessage(
        { target: renderer, type: "GETSCENEPROCESS", payload: null },
        true,
      ) as number
      : 0;
    send(easing.current);
  } catch (error) {
    log.warning("refresh failed: {error}", { error: String(error) });
  } finally {
    refreshing = false;
  }
}

function failSampler(error: unknown): void {
  samplerFailed = true;
  state.problem = "The game's window cannot be read";
  log.error("cannot read the game's window: {error}", { error: String(error) });
}

function readSample(): void {
  // Null once the mod stops.
  if (!sampler || !state.config.automatic) return;
  try {
    const picture = sampler.read();
    if (picture) state.ambient = measure(picture);
  } catch (error) {
    failSampler(error);
  }
  easing.aim(tintFor(state.config, state.ambient));
}

function sample(): void {
  if (!state.config.automatic) {
    state.ambient = null;
    state.problem = null;
  } else if (Deno.build.os !== "linux") {
    state.problem = "Following the game works on Linux only for now";
  } else if (!state.scenePid) {
    state.ambient = null;
    state.problem = "No game is running";
  } else if (!samplerFailed) {
    try {
      sampler ??= new X11Sampler();
      // Without a window (minimised) the last measurement stands: the world is still there.
      const shown = sampler.request(state.scenePid);
      state.problem = shown ? null : "The game's window is not visible on the desktop";
      if (shown) setTimeout(readSample, READ_DELAY_MS);
    } catch (error) {
      failSampler(error);
    }
  }
  easing.aim(tintFor(state.config, state.ambient));
}

function step(): void {
  const now = performance.now();
  const elapsed = now - lastStep;
  lastStep = now;
  if (easing.step(elapsed)) send(easing.current);
}

function save(): void {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      Deno.mkdirSync(dirname(configPath), { recursive: true });
      Deno.writeTextFileSync(configPath, JSON.stringify(state.config, null, 2));
    } catch (error) {
      log.warning("settings not saved: {error}", { error: String(error) });
    }
  }, 200);
}

new PostMan(
  state,
  {
    __INIT__: () => {
      void refresh();
      timers.push(
        setInterval(() => void refresh(), REFRESH_MS),
        setInterval(sample, SAMPLE_MS),
        setInterval(step, STEP_MS),
      );
    },
    GETSTATE: () => status(),
    UPDATECONFIG: (patch: Partial<AmbientConfig>) => {
      state.config = sanitizeConfig({ ...state.config, ...(patch ?? {}) });
      if (!state.config.automatic) state.ambient = null;
      easing.aim(tintFor(state.config, state.ambient), true);
      save();
      return status();
    },
    __SHUTDOWN__: () => {
      for (const timer of timers) clearInterval(timer);
      send([1, 1, 1]);
      sampler?.close();
      sampler = null;
    },
  } as const,
);
