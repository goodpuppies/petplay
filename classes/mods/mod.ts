/**
 * What a mod's code gets (`markdown/petplay-modloader/README.md`).
 *
 * A mod's `main` module (named in its `mod.json`) runs in the mod's own actor
 * (`petplay/modHost.ts`). Its default export is called once with a `Mod`:
 *
 * ```ts
 * import type { Mod } from "@petplay/classes/mods/mod.ts";
 *
 * export default async function start(mod: Mod) {
 *   await mod.shell.addSettingsPage({ id: "camera", …, page: new URL("./cameraPage.tsx", import.meta.url) });
 *   await mod.loadInto("webxr", new URL("./inScene.ts", import.meta.url));
 *   await mod.createActor(new URL("./worker.ts", import.meta.url));
 * }
 * ```
 *
 * Everything a mod changes goes through calls like these, and PetPlay records each one against
 * the mod. Turning the mod off undoes all of it: its pages leave the shell, every module it loaded
 * into another actor runs its cleanup, its actors stop, and the cleanup `start` returned runs.
 */
import type { ActorId } from "../../submodules/stageforge/src/lib/types.ts";
import type { IconName } from "../environment/ui/icons.tsx";

/** A page in the settings window's sidebar. */
export type SettingsPageSpec = {
  id: string;
  label: string;
  subtitle: string;
  icon: IconName;
  /** Placed after this category: a built-in one ("general", "text", "install", …) or a mod's. */
  after?: string;
  /**
   * A module whose default export is the page's React component, with props
   * `{ showGuides: boolean; active: boolean }`. The shell imports it in the worker that draws the
   * settings window, which is not the mod's.
   */
  page: URL | string;
};

/** Extending PetPlay's own chrome. The one part of the mod surface meant to stay stable. */
export interface ModShell {
  addSettingsPage(spec: SettingsPageSpec): Promise<void>;
}

export interface Mod {
  /** The mod's id: its folder name. */
  readonly id: string;
  /** The mod's folder, as a `file:` URL ending in `/`. */
  readonly dir: string;
  readonly shell: ModShell;
  /**
   * Runs a module inside another actor's worker, by the actor's name in PetPlay's registry
   * ("webxr", "vrcPeers", … — `GETACTORREGISTRY` on `main`). Its default export is called there
   * and may return a cleanup, which runs when the mod is turned off. Only actors that accept mod
   * code take it (`classes/mods/modTargets.ts`).
   */
  loadInto(actor: string, module: URL | string): Promise<void>;
  /** Creates an actor owned by the mod: it stops when the mod is turned off. */
  createActor(module: URL | string, options?: { worker?: "thread" | "process" }): Promise<ActorId>;
}

/** A mod's `main` default export. A returned function runs when the mod is turned off. */
export type ModStart = (mod: Mod) => void | (() => void) | Promise<void | (() => void)>;

/** `MODLOAD`, sent to an actor that accepts mod code. */
export type ModLoadRequest = { owner: string; url: string };
/** `MODADDSETTINGSPAGE`, sent to the shell (`webxr`). */
export type ModSettingsPageRequest = {
  owner: string;
  spec: Omit<SettingsPageSpec, "page"> & { page: string };
};
/** `MODUNLOAD`: undo everything `owner` loaded or added in this actor. */
export type ModUnloadRequest = { owner: string };
