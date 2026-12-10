/**
 * Starts a `modHost` actor for each enabled mod (`classes/mods/catalog.ts`) and stops it when the
 * mod is turned off (`SETDISABLEDMODS`, from `webxr`, which owns the settings file).
 *
 * `LOADMOD` / `UNLOADMOD` load a mod from any folder for as long as nobody unloads it: the
 * control-plane path (`POST /message` to `modManager`), also used by the mods playtest.
 */
import { actorState, PostMan } from "../submodules/stageforge/mod.ts";
import { type ActorId, resolveActorId } from "../submodules/stageforge/src/lib/types.ts";
import { getPetplayLogger, initLogging } from "../classes/logging.ts";
import { getSetting, loadSettings } from "../classes/settings.ts";
import { listMods, parseManifest } from "../classes/mods/catalog.ts";
import type { StartModRequest } from "./modHost.ts";

initLogging({ actor: "modManager" });
const log = getPetplayLogger(["mods"]);

type Running = { host: ActorId; dir: string; main: string };

const state = actorState({
  name: "mod_manager",
  mainActor: null as string | null,
  shell: null as string | null,
});

const running = new Map<string, Running>();
/** Mods loaded by `LOADMOD`, by id: kept across `SETDISABLEDMODS`. */
const loaded = new Map<string, { dir: string; main: string }>();

new PostMan(
  state,
  {
    __INIT__: () => {},
    STARTMODS: async (payload: { mainActor: string; shell: string }) => {
      state.mainActor = payload.mainActor;
      state.shell = payload.shell;
      loadSettings();
      await PostMan.PostMessage(
        { target: payload.shell, type: "SETMODMANAGER", payload: state.id },
        true,
      );
      await sync(getSetting("disabledMods"));
      return status();
    },
    SETDISABLEDMODS: async (disabled: string[]) => {
      await sync(disabled);
      return status();
    },
    LOADMOD: async (payload: { dir: string }) => {
      const dir = new URL(payload.dir.endsWith("/") ? payload.dir : `${payload.dir}/`);
      const id = decodeURIComponent(dir.pathname.split("/").filter(Boolean).at(-1) ?? "");
      const info = parseManifest(id, dir, "user", Deno.readTextFileSync(new URL("mod.json", dir)));
      if (info.error != null || info.main == null) {
        throw new Error(info.error ?? `mod ${id} has no main`);
      }
      loaded.set(id, { dir: info.dir, main: info.main });
      await stop(id);
      await start(id, info.dir, info.main);
      return status();
    },
    UNLOADMOD: async (payload: { id: string }) => {
      loaded.delete(payload.id);
      await stop(payload.id);
      return status();
    },
    STATUS: () => status(),
    __SHUTDOWN__: async () => {
      for (const id of [...running.keys()]) await stop(id);
    },
  } as const,
);

function status() {
  return Object.fromEntries([...running].map(([id, r]) => [id, { host: r.host, main: r.main }]));
}

async function sync(disabled: readonly string[]) {
  const wanted = new Map<string, { dir: string; main: string }>();
  for (const mod of listMods()) {
    if (mod.error == null && mod.main != null && !disabled.includes(mod.id)) {
      wanted.set(mod.id, { dir: mod.dir, main: mod.main });
    }
  }
  for (const [id, mod] of loaded) wanted.set(id, mod);
  for (const id of [...running.keys()]) {
    if (wanted.get(id)?.main !== running.get(id)!.main) await stop(id);
  }
  for (const [id, mod] of wanted) {
    if (!running.has(id)) await start(id, mod.dir, mod.main);
  }
}

async function start(id: string, dir: string, main: string) {
  if (state.mainActor == null || state.shell == null) return;
  const host = resolveActorId(await PostMan.create("./modHost.ts", import.meta.url));
  running.set(id, { host, dir, main });
  const request: StartModRequest = {
    id,
    dir,
    main,
    mainActor: state.mainActor,
    shell: state.shell,
  };
  try {
    await PostMan.PostMessage({ target: host, type: "STARTMOD", payload: request }, true);
  } catch (error) {
    log.error("mod {id} failed to start: {error}", { id, error: String(error) });
    // Undo whatever it did before failing, and keep it stopped.
    await stop(id);
  }
}

async function stop(id: string) {
  const r = running.get(id);
  if (r == null) return;
  running.delete(id);
  await PostMan.PostMessage({ target: r.host, type: "STOPMOD", payload: null }, true).catch(
    (error) => log.warning("mod {id}: STOPMOD failed: {error}", { id, error: String(error) }),
  );
  await PostMan.shutdown(r.host).catch(() => {});
}
