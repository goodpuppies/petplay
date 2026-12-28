/**
 * One mod's own actor (`markdown/petplay-modloader/README.md`): runs the mod's `main` with its
 * handle (`classes/mods/mod.ts`). Created and stopped by `modManager`.
 *
 * Stopping it is the mod's off switch, with no bookkeeping here:
 * - it owns every actor the mod creates (`ownsCreated`), so stageforge stops them with it;
 * - actors that took the mod's code or pages hold this actor in their addressbook, and clean up
 *   when it leaves (`classes/mods/modTargets.ts`);
 * - the function `start` returned runs in `__SHUTDOWN__`.
 */
import { fileURLToPath } from "node:url";
import { actorState, PostMan } from "../submodules/stageforge/mod.ts";
import { getPetplayLogger, initLogging, logNotice } from "../classes/logging.ts";
import type {
  KeyboardButtonSpec,
  Mod,
  ModStart,
  SettingsPageSpec,
  WristButtonSpec,
} from "../classes/mods/mod.ts";

initLogging({ actor: "modHost" });
const log = getPetplayLogger(["mods"]);

export type StartModRequest = {
  id: string;
  dir: string;
  main: string;
  /** For actor names: `main` answers `GETACTORREGISTRY`. */
  mainActor: string;
  /** The shell: `webxr`. */
  shell: string;
};

const state = actorState({
  name: "mod_host",
  modId: null as string | null,
});

let stopFromStart: (() => void) | null = null;

const postman = new PostMan(
  state,
  {
    __INIT__: () => {},
    STARTMOD: async (payload: StartModRequest) => {
      state.modId = payload.id;
      const module = await import(payload.main) as { default?: unknown };
      if (typeof module.default !== "function") {
        throw new Error(
          `mod ${payload.id}: ${payload.main} has no default-exported start function`,
        );
      }
      const stop = await (module.default as ModStart)(handle(payload));
      if (typeof stop === "function") stopFromStart = stop;
      log.info("mod {id} started", { id: payload.id });
      return status();
    },
    __SHUTDOWN__: () => {
      const id = state.modId;
      try {
        stopFromStart?.();
      } catch (error) {
        log.error("mod {id}: its stop function threw: {error}", { id, error: String(error) });
      }
      stopFromStart = null;
      log.info("mod {id} stopped", { id });
    },
    /** The mod's id, and its contacts: the actors it created among them. */
    STATUS: () => status(),
  } as const,
);
postman.ownsCreated = true;

function status() {
  return { id: state.modId, contacts: [...state.addressBook].map(String) };
}

async function resolveActor(name: string, mainActor: string): Promise<string> {
  const registry = await PostMan.PostMessage(
    { target: mainActor, type: "GETACTORREGISTRY", payload: null },
    true,
  ) as Record<string, string>;
  const id = registry[name] ?? await PostMan.find(name);
  if (!id) throw new Error(`no actor named "${name}" (known: ${Object.keys(registry).join(", ")})`);
  return id;
}

function withReloadNonce(url: URL | string): string {
  const u = new URL(String(url));
  // Bust Deno's per-worker ESM cache so toggling a mod off/on or hot-reloading picks up edits.
  u.searchParams.set("_modv", String(Date.now()));
  return u.href;
}

function handle(req: StartModRequest): Mod {
  const owner = req.id;
  const host = String(state.id);
  return {
    id: req.id,
    dir: req.dir,
    shell: {
      async addSettingsPage(spec: SettingsPageSpec) {
        await PostMan.PostMessage({
          target: req.shell,
          type: "MODADDSETTINGSPAGE",
          payload: { owner, host, spec: { ...spec, page: withReloadNonce(spec.page) } },
        }, true);
      },
      async addWristButton(spec: WristButtonSpec) {
        await PostMan.PostMessage({
          target: req.shell,
          type: "MODADDWRISTBUTTON",
          payload: { owner, host, spec },
        }, true);
      },
      async setWristButtonActive(id: string, active: boolean) {
        await PostMan.PostMessage({
          target: req.shell,
          type: "MODSETWRISTBUTTONACTIVE",
          payload: { id, active },
        }, true);
      },
      async addKeyboardButton(spec: KeyboardButtonSpec) {
        await PostMan.PostMessage({
          target: req.shell,
          type: "MODADDKEYBOARDBUTTON",
          payload: { owner, host, spec },
        }, true);
      },
    },
    async loadInto(actor, module) {
      const target = await resolveActor(actor, req.mainActor);
      await PostMan.PostMessage({
        target,
        type: "MODLOAD",
        payload: { owner, host, url: withReloadNonce(module) },
      }, true);
    },
    async addApp({ icon, tooltip }) {
      const target = await resolveActor("sceneActors", req.mainActor);
      const dir = fileURLToPath(req.dir);
      // Already running when this mod was only restarted.
      const active = await PostMan.PostMessage({
        target,
        type: "OFFERAPP",
        payload: { dir, button: owner, host },
      }, true) as boolean;
      await this.shell.addWristButton({
        id: owner,
        icon,
        tooltip,
        active,
        target,
        type: "TOGGLE",
        payload: { dir },
      });
    },
    notice(text, props, options) {
      logNotice(["mods", req.id], text, props, options);
    },
  };
}
