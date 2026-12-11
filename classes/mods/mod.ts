/**
 * What a mod's code gets (`markdown/petplay-modloader/README.md`).
 *
 * A mod's `main` module (named in its `mod.json`) runs in the mod's own actor
 * (`petplay/modHost.ts`). Its default export is called once with a `Mod`:
 *
 * ```ts
 * import type { Mod } from "@petplay/classes/mods/mod.ts";
 * import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
 *
 * export default async function start(mod: Mod) {
 *   await mod.shell.addSettingsPage({ id: "camera", …, page: new URL("./cameraPage.tsx", import.meta.url) });
 *   await mod.loadInto("webxr", new URL("./inScene.ts", import.meta.url));
 *   await PostMan.create(new URL("./worker.ts", import.meta.url));
 * }
 * ```
 *
 * Turning the mod off stops its actor, and that undoes everything without a record of what the
 * mod did: the actors it created with `PostMan.create` stop with it (the host owns what it
 * creates), its pages leave the shell and every module it loaded into another actor runs its
 * cleanup (those actors see the host leave their addressbook), and the cleanup `start` returned
 * runs.
 */
import type { IconName } from "../environment/ui/icons.tsx";

/** A page in the settings window's sidebar. */
export type SettingsPageSpec = {
  id: string;
  label: string;
  /** Ignored: the settings window shows only the label. Kept so older mods still type-check. */
  subtitle?: string;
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
   * ("webxr", "peers", … — `GETACTORREGISTRY` on `main`). Its default export is called there
   * and may return a cleanup, which runs when the mod is turned off. Only actors that accept mod
   * code take it (`classes/mods/modTargets.ts`).
   */
  loadInto(actor: string, module: URL | string): Promise<void>;
}

/** A mod's `main` default export. A returned function runs when the mod is turned off. */
export type ModStart = (mod: Mod) => void | (() => void) | Promise<void | (() => void)>;

/**
 * `MODLOAD`, sent to an actor that accepts mod code. `owner` is the mod's id; `host` its actor,
 * whose leaving undoes the load.
 */
export type ModLoadRequest = { owner: string; host: string; url: string };
/** `MODADDSETTINGSPAGE`, sent to the shell (`webxr`). */
export type ModSettingsPageRequest = {
  owner: string;
  host: string;
  spec: Omit<SettingsPageSpec, "page"> & { page: string };
};
