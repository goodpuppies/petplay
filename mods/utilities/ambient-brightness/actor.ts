import { dirname, join } from "@std/path";
import { type ActorId, actorState, PostMan, System } from "@petplay/submodules/stageforge/mod.ts";
import { configDir } from "@petplay/classes/appPaths.ts";
import { getPetplayLogger, initLogging } from "@petplay/classes/logging.ts";
import { OVERLAY_TINT_ACTORS, type OverlayTint } from "@petplay/classes/overlayTint.ts";
import { type WindowStatus, type WindowWatch, watchWindow } from "@petplay/classes/watchWindow.ts";
import {
  type Ambient,
  type AmbientConfig,
  measure,
  sanitizeConfig,
  tintFor,
  TintEasing,
} from "./ambient.ts";

initLogging({ actor: "ambientBrightness" });
const log = getPetplayLogger(["ambientBrightness"]);

const STEP_MS = 100;
/** Finds new overlay actors, and renews the tint (`OVERLAY_TINT_HOLD_MS`). */
const REFRESH_MS = 4000;

const PROBLEMS: Partial<Record<WindowStatus, string>> = {
  "no-game": "No game is running",
  "no-window": "The game's window is not visible on the desktop",
  failed: "The game's window cannot be read",
  unsupported: "Following the game does not work on this system",
};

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
  problem: null as string | null,
});

const easing = new TintEasing();
let owners: ActorId[] = [];
let watch: WindowWatch | null = null;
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
    send(easing.current);
  } catch (error) {
    log.warning("refresh failed: {error}", { error: String(error) });
  } finally {
    refreshing = false;
  }
}

function follow(): void {
  easing.aim(tintFor(state.config, state.ambient));
}

/** Watches the game while there is something to follow it for. */
function watchGame(): void {
  if (state.config.automatic === (watch !== null)) return;
  if (watch) {
    void watch.stop();
    watch = null;
    state.ambient = null;
    state.problem = null;
    return;
  }
  watch = watchWindow({
    window: "game",
    fps: 1,
    maxWidth: 48,
    onFrame: ({ pixels }) => {
      state.ambient = measure(pixels);
      follow();
    },
    onStatus: (status) => {
      state.problem = PROBLEMS[status] ?? null;
      // Without a window (minimised) the last measurement stands: the world is still there.
      if (status === "no-game") state.ambient = null;
      follow();
    },
  });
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
      follow();
      watchGame();
      timers.push(
        setInterval(() => void refresh(), REFRESH_MS),
        setInterval(step, STEP_MS),
      );
    },
    GETSTATE: () => status(),
    UPDATECONFIG: (patch: Partial<AmbientConfig>) => {
      state.config = sanitizeConfig({ ...state.config, ...(patch ?? {}) });
      watchGame();
      easing.aim(tintFor(state.config, state.ambient), true);
      save();
      return status();
    },
    __SHUTDOWN__: async () => {
      for (const timer of timers) clearInterval(timer);
      send([1, 1, 1]);
      await watch?.stop();
      watch = null;
    },
  } as const,
);
