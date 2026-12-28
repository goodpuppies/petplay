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
import type { HudMessageOptions } from "../toasterTypes.ts";

/** A page in the settings window's sidebar. */
export type SettingsPageSpec = {
  id: string;
  label: string;
  /** Ignored: the settings window shows only the label. Kept so older mods still type-check. */
  subtitle?: string;
  icon: IconName;
  /** Placed after this page of the same mod. */
  after?: string;
  /**
   * A module whose default export is the page's React component, with props
   * `{ showGuides: boolean; active: boolean }`. The shell imports it in the worker that draws the
   * settings window, which is not the mod's.
   */
  page: URL | string;
};

/** A 1×1 action/toggle tile on the wrist menu's main face. */
export type WristButtonSpec = {
  id: string;
  icon: IconName;
  tooltip: string;
  /** Initial active highlight state (optional). */
  active?: boolean;
  /** Actor name (or id) to message when clicked. */
  target: string;
  /** Message type sent to `target` when clicked. */
  type: string;
  /** Optional payload sent with `type`. */
  payload?: unknown;
};

/**
 * A button on the VR keyboard, in the strip under its keys. `target` gets `type` when it is pressed
 * and again when it is let go, with a {@link KeyboardButtonPress}.
 */
export type KeyboardButtonSpec = {
  id: string;
  icon: IconName;
  /** Shown beside the icon while there is no `label`. */
  tooltip: string;
  /** Actor name (or id) to message. */
  target: string;
  type: string;
};
export type KeyboardButtonPress = { id: string; pressed: boolean };

/** What a keyboard button shows; a field left out stays as it was. */
export type KeyboardButtonState = {
  icon?: IconName;
  active?: boolean;
  /** Instead of the tooltip; null brings it back. */
  label?: string | null;
  /** 0 to 1: fills the button that far, for a sound level or a download; null for no bar. */
  fill?: number | null;
};

/** Extending PetPlay's own chrome. The one part of the mod surface meant to stay stable. */
export interface ModShell {
  addSettingsPage(spec: SettingsPageSpec): Promise<void>;
  addWristButton(spec: WristButtonSpec): Promise<void>;
  setWristButtonActive(id: string, active: boolean): Promise<void>;
  /** To type text, use `typeText` (`classes/typeText.ts`). */
  addKeyboardButton(spec: KeyboardButtonSpec): Promise<void>;
}

/** The mod's folder as an app in the scene (`actor.tsx`, docs/development/scene-actors.md). */
export type AppSpec = { icon: IconName; tooltip: string };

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
  /**
   * Adds a wrist tile that runs this folder's `actor.tsx` in the scene and shares it with trusted
   * people in the instance, or takes it away. It also goes when the mod stops.
   */
  addApp(spec: AppSpec): Promise<void>;
  /**
   * Logs at the `notice` level under `petplay.mods.<id>`: occasional debug information, which the
   * Toaster mod shows in the headset. `{name}` in the text is filled from `props`. In other
   * actors use `logNotice` (`classes/logging.ts`), or `classes/toaster.ts` for messages the
   * log should not have or that belong at a place in the scene.
   */
  notice(text: string, props?: Record<string, unknown>, options?: HudMessageOptions): void;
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
/** `MODADDWRISTBUTTON`, sent to the shell (`webxr`) and synced to `chromeUi`. */
export type ModWristButtonRequest = {
  owner: string;
  host: string;
  spec: WristButtonSpec;
};
/** `MODSETWRISTBUTTONACTIVE`, updates a wrist button's active highlight. */
export type ModWristButtonActiveRequest = { id: string; active: boolean };
/** `MODADDKEYBOARDBUTTON`, sent to `webxr`, which draws the keyboard. */
export type ModKeyboardButtonRequest = { owner: string; host: string; spec: KeyboardButtonSpec };
/** `MODSETKEYBOARDBUTTON`: any actor of the mod may send it (`setKeyboardButton`). */
export type ModKeyboardButtonStateRequest = { id: string; state: KeyboardButtonState };
/** Serialized wrist button snapshot synced from `webxr` to `chromeUi`. */
export type ModWristButtonSnapshot = {
  id: string;
  icon: IconName;
  tooltip: string;
  active: boolean;
};
