/**
 * One mod's own actor (`markdown/petplay-modloader/README.md`): runs the mod's `main` with its
 * handle (`classes/mods/mod.ts`) and records everything the mod does, so `STOPMOD` can undo it.
 * Created and stopped by `modManager`.
 */
import { actorState, PostMan } from "../submodules/stageforge/mod.ts";
import { type ActorId, resolveActorId } from "../submodules/stageforge/src/lib/types.ts";
import { getPetplayLogger, initLogging } from "../classes/logging.ts";
import type { Mod, ModStart, SettingsPageSpec } from "../classes/mods/mod.ts";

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
  /** Actors that hold something of this mod's (`MODLOAD`, `MODADDSETTINGSPAGE`). */
  touched: [] as string[],
  actors: [] as string[],
});

let stopFromStart: (() => void) | null = null;

new PostMan(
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
    STOPMOD: async () => {
      const id = state.modId;
      if (id == null) return status();
      try {
        stopFromStart?.();
      } catch (error) {
        log.error("mod {id}: its stop function threw: {error}", { id, error: String(error) });
      }
      stopFromStart = null;
      for (const target of state.touched) {
        await PostMan.PostMessage({ target, type: "MODUNLOAD", payload: { owner: id } }, true)
          .catch((error) =>
            log.warning("mod {id}: unload in {target} failed: {error}", {
              id,
              target,
              error: String(error),
            })
          );
      }
      for (const actor of state.actors) {
        await PostMan.shutdown(actor as ActorId).catch(() => {});
      }
      state.touched = [];
      state.actors = [];
      log.info("mod {id} stopped", { id });
      return status();
    },
    STATUS: () => status(),
  } as const,
);

function status() {
  return { id: state.modId, touched: [...state.touched], actors: [...state.actors] };
}

function touch(target: string) {
  if (!state.touched.includes(target)) state.touched.push(target);
}

async function resolveActor(name: string, mainActor: string): Promise<string> {
  const registry = await PostMan.PostMessage(
    { target: mainActor, type: "GETACTORREGISTRY", payload: null },
    true,
  ) as Record<string, string>;
  const id = registry[name];
  if (!id) throw new Error(`no actor named "${name}" (known: ${Object.keys(registry).join(", ")})`);
  return id;
}

function handle(req: StartModRequest): Mod {
  const owner = req.id;
  return {
    id: req.id,
    dir: req.dir,
    shell: {
      async addSettingsPage(spec: SettingsPageSpec) {
        touch(req.shell);
        await PostMan.PostMessage({
          target: req.shell,
          type: "MODADDSETTINGSPAGE",
          payload: { owner, spec: { ...spec, page: String(spec.page) } },
        }, true);
      },
    },
    async loadInto(actor, module) {
      const target = await resolveActor(actor, req.mainActor);
      touch(target);
      await PostMan.PostMessage({
        target,
        type: "MODLOAD",
        payload: { owner, url: String(module) },
      }, true);
    },
    async createActor(module, options) {
      // As a string: `create` posts it to the System actor, and a URL object does not survive
      // the copy between workers.
      const href = new URL(String(module)).href;
      // A worker whose module is missing takes the whole host down with it, so a typo in a
      // mod's path must fail here instead.
      if (href.startsWith("file:")) await Deno.stat(new URL(href));
      const actor = await PostMan.create(
        href as Parameters<typeof PostMan.create>[0],
        undefined,
        options?.worker === "process" ? { worker: "process" } : undefined,
      );
      const id = resolveActorId(actor);
      state.actors.push(id);
      return id;
    },
  };
}
