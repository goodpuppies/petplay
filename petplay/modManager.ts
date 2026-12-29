/**
 * Starts a `modHost` actor for each enabled mod (`classes/mods/catalog.ts`) and stops it when the
 * mod is turned off (`SETMODSETTINGS`, from `webxr`, which owns the settings file).
 *
 * `LOADMOD` / `UNLOADMOD` load a mod from any folder for as long as nobody unloads it: the
 * control-plane path (`POST /message` to `modManager`), also used by the mods playtest.
 */
import { actorState, PostMan } from "../submodules/stageforge/mod.ts";
import { type ActorId, resolveActorId } from "../submodules/stageforge/src/lib/types.ts";
import { getPetplayLogger, initLogging } from "../classes/logging.ts";
import { applyRemoteSetting, getSetting, loadSettings } from "../classes/settings.ts";
import { listMods, parseManifest, readModFolder, rescanMods } from "../classes/mods/catalog.ts";
import { type DiscoveredMod, ModDiscovery } from "../classes/mods/modDiscovery.ts";
import { isModHotReloadEnabled, ModHotReloader } from "../classes/mods/modHotReload.ts";
import type { StartModRequest } from "./modHost.ts";
import type { ModStates } from "../classes/mods/modStates.ts";

initLogging({ actor: "modManager" });
const log = getPetplayLogger(["mods"]);

type Running = { host: ActorId; dir: string; main: string };

const state = actorState({
  name: "mod_manager",
  mainActor: null as string | null,
  shell: null as string | null,
});

const running = new Map<string, Running>();
/** Why a mod is not running: it failed to start, or its actor left without being stopped. */
const failed = new Map<string, string>();
/** Restarts under way, each with the ids of its mods. */
const restarts = new Set<ReadonlySet<string>>();
/** Mods loaded by `LOADMOD`, by id: kept across `SETMODSETTINGS`. */
const loaded = new Map<string, { dir: string; main: string }>();
/** Mods discovered over loopback mDNS (`_petplay-mod._tcp.local`), keyed by service fullName. */
const discovered = new Map<string, { id: string; dir: string; main: string; port: number }>();
let discovery: ModDiscovery | null = null;
const hotReloader: ModHotReloader | null = isModHotReloadEnabled()
  ? new ModHotReloader({
    getShell: () => state.shell,
    getModHost: (id) => running.get(id)?.host ? String(running.get(id)!.host) : null,
    restartMod: async (id) => {
      const r = running.get(id);
      if (!r) return;
      const { dir, main } = r;
      await restarting([id], async () => {
        await stop(id);
        await start(id, dir, main);
      });
      tellShell();
    },
    log: (message) => log.info("{message}", { message }),
  })
  : null;

const postman = new PostMan(
  state,
  {
    __INIT__: () => {},
    __SNAPSHOT__: () => ({
      mainActor: state.mainActor,
      shell: state.shell,
      loaded: [...loaded.entries()],
    }),
    __RESTORE__: async (
      snapshot: {
        mainActor: string | null;
        shell: string | null;
        loaded?: Array<[string, { dir: string; main: string }]>;
      } | null,
    ) => {
      if (!snapshot) return true;
      state.mainActor = snapshot.mainActor;
      state.shell = snapshot.shell;
      loaded.clear();
      for (const [id, entry] of snapshot.loaded ?? []) loaded.set(id, entry);
      loadSettings();
      if (state.shell) {
        await PostMan.PostMessage(
          { target: state.shell, type: "SETMODMANAGER", payload: state.id },
          true,
        ).catch(() => {});
        await sync(getSetting("disabledMods"));
        if (getSetting("userMods")) startDiscovery();
      }
      return true;
    },
    /** Called by `webxr` after it hot-reloads so running mods re-register pages, overlays, and wrist buttons. */
    SHELLREADY: async (payload: { shell: string }) => {
      if (!payload?.shell) return false;
      state.shell = payload.shell;
      await PostMan.PostMessage(
        { target: payload.shell, type: "SETMODMANAGER", payload: state.id },
        true,
      ).catch(() => {});
      // Restart running mods cleanly so their start(mod) re-registers into the fresh shell.
      await restarting([...running.keys()], async () => {
        for (const id of [...running.keys()]) await stop(id);
        rescanMods();
        await sync(getSetting("disabledMods"));
      });
      return status();
    },
    /** Whether the mod is stopped only to start again (`petplay/sceneActors.ts`). */
    ISRESTARTING: (id: string) => [...restarts].some((ids) => ids.has(id)),
    STARTMODS: async (payload: { mainActor: string; shell: string }) => {
      state.mainActor = payload.mainActor;
      state.shell = payload.shell;
      loadSettings();
      await PostMan.PostMessage(
        { target: payload.shell, type: "SETMODMANAGER", payload: state.id },
        true,
      );
      await sync(getSetting("disabledMods"));
      if (getSetting("userMods")) startDiscovery();
      return status();
    },
    /** From `webxr`, which owns the settings file, when mod settings change. */
    SETMODSETTINGS: async (
      payload: { userMods: boolean; disabledMods: string[]; extraModPaths?: string[] },
    ) => {
      applyRemoteSetting("userMods", payload.userMods);
      applyRemoteSetting("disabledMods", payload.disabledMods);
      if (Array.isArray(payload.extraModPaths)) {
        applyRemoteSetting("extraModPaths", payload.extraModPaths);
      }
      if (payload.userMods) {
        startDiscovery();
      } else {
        await stopDiscovery();
      }
      // Turning mods on or off or changing extraModPaths changes which mods there are.
      rescanMods();
      await sync(payload.disabledMods);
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
      tellShell();
      return status();
    },
    UNLOADMOD: async (payload: { id: string }) => {
      loaded.delete(payload.id);
      failed.delete(payload.id);
      await stop(payload.id);
      tellShell();
      return status();
    },
    STATUS: () => status(),
    DISCOVEREDMODS: () => discovery?.list() ?? [],
    __SHUTDOWN__: async (payload?: { reason?: string }) => {
      hotReloader?.stopAll();
      await stopDiscovery();
      if (payload?.reason === "process-exit") {
        // `shutdownAll({ terminate: false })` already ran `__SHUTDOWN__` on every mod host
        // worker and intentionally keeps in-process workers idle until `Deno.exit` (calling
        // `worker.terminate()` during native teardown segfaults on Linux ARM64).
        running.clear();
        return;
      }
      for (const id of [...running.keys()]) await stop(id);
    },
  } as const,
);

// A host that leaves without `stop` (its worker died) leaves its mod off, with a reason.
postman.onContactRemoved((contact) => {
  for (const [id, r] of running) {
    if (String(r.host) !== String(contact)) continue;
    running.delete(id);
    failed.set(id, "its actor stopped unexpectedly; turn it off and on to restart it");
    log.error("mod {id}: its actor stopped unexpectedly", { id });
    tellShell();
  }
});

/** The Mods page's view of every mod that runs or failed (`classes/mods/modStates.ts`). */
function modStates(): ModStates {
  const states: ModStates = {};
  for (const id of running.keys()) states[id] = { running: true, error: null };
  for (const [id, error] of failed) states[id] = { running: false, error };
  return states;
}

function tellShell() {
  if (state.shell == null) return;
  PostMan.PostMessage({ target: state.shell, type: "MODSTATES", payload: modStates() });
}

function status() {
  return Object.fromEntries([...running].map(([id, r]) => [id, { host: r.host, main: r.main }]));
}

async function restarting(ids: string[], step: () => Promise<void>): Promise<void> {
  const restart = new Set(ids);
  restarts.add(restart);
  try {
    await step();
  } finally {
    restarts.delete(restart);
  }
}

async function sync(disabled: readonly string[]) {
  const wanted = new Map<string, { dir: string; main: string }>();
  if (getSetting("userMods")) {
    for (const mod of listMods()) {
      if (mod.error == null && mod.main != null && !disabled.includes(mod.id)) {
        wanted.set(mod.id, { dir: mod.dir, main: mod.main });
      }
    }
    for (const [id, mod] of loaded) wanted.set(id, mod);
    for (const mod of discovered.values()) wanted.set(mod.id, { dir: mod.dir, main: mod.main });
  }
  // A failure only stays listed for a mod that is still wanted; turning it off clears it.
  for (const id of [...failed.keys()]) if (!wanted.has(id)) failed.delete(id);
  for (const id of [...running.keys()]) {
    if (wanted.get(id)?.main !== running.get(id)!.main) await stop(id);
  }
  for (const [id, mod] of wanted) {
    if (!running.has(id) && !failed.has(id)) await start(id, mod.dir, mod.main);
  }
  tellShell();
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
  failed.delete(id);
  try {
    await PostMan.PostMessage({ target: host, type: "STARTMOD", payload: request }, true);
    hotReloader?.watch(id, dir);
  } catch (error) {
    log.error("mod {id} failed to start: {error}", { id, error: String(error) });
    failed.set(id, `failed to start: ${error instanceof Error ? error.message : String(error)}`);
    // Undo whatever it did before failing, and keep it stopped.
    await stop(id);
  }
}

async function stop(id: string) {
  hotReloader?.unwatch(id);
  const r = running.get(id);
  if (r == null) return;
  running.delete(id);
  // The host's leaving undoes the mod (`modHost.ts`).
  await PostMan.shutdown(r.host).catch(
    (error) => log.warning("mod {id}: stopping failed: {error}", { id, error: String(error) }),
  );
}

async function stopDiscovery() {
  await discovery?.stop();
  discovery = null;
  discovered.clear();
}

function startDiscovery() {
  // Off in playtests: a companion app running on this PC would add its mod to the test server.
  if (discovery || Deno.env.get("PETPLAY_MOD_DISCOVERY") === "0") return;
  discovery = new ModDiscovery({
    log: (message) => log.info("{message}", { message }),
    onAdd: async (mod: DiscoveredMod) => {
      const info = readModFolder(mod.path, "user");
      if (info.error != null || info.main == null) {
        throw new Error(info.error ?? `discovered mod at ${mod.path} has no main`);
      }
      // Attach ?port=<port> so companion-app mods can read their app's port via import.meta.url.
      const mainUrl = new URL(info.main);
      mainUrl.searchParams.set("port", String(mod.port));
      discovered.set(mod.key, { id: info.id, dir: info.dir, main: mainUrl.href, port: mod.port });
      await sync(getSetting("disabledMods"));
    },
    onRemove: async (key: string) => {
      if (!discovered.delete(key)) return;
      await sync(getSetting("disabledMods"));
    },
  });
  discovery.start();
}
