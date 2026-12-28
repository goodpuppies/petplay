/**
 * Places in PetPlay's UI that mods add to. Each is a registry (`registry.ts`) that the UI reads
 * alongside its own entries; a mod contributes from a component mounted on that surface.
 */
import { useSyncExternalStore } from "react";
import type React from "react";
import type { IconName } from "../environment/ui/icons.tsx";
import type { SpatialMessage, Vec3 } from "../toasterTypes.ts";
import { createRegistry } from "./registry.ts";

/**
 * A page of a mod in the settings window. The sidebar's Mods side has one entry per mod; a mod with
 * several pages has them as tabs. Surface: `settings`.
 */
export type SettingsCategoryContribution = {
  id: string;
  /** The mod it belongs to. */
  mod?: string;
  label: string;
  icon: IconName;
  /** Placed after this page of the same mod. */
  after?: string;
  /**
   * The page, built from `classes/environment/ui/settingsControls.tsx` (`SettingsPage` and
   * `SettingCell`). `active` is true while the category is the one shown; a hidden page stays
   * mounted.
   */
  Page: React.ComponentType<{ showGuides: boolean; active: boolean }>;
  /** Set by {@link bumpModHotVersion}: a new value remounts the page. */
  hotVersion?: number;
};

/** A page on the wrist menu, opened by a pill on its Settings page. Surface: `wrist`. */
export type WristPageContribution = {
  id: string;
  /** The pill's text. */
  label: string;
  /** Placed after this pill ("wrist", "monitors", "layouts", "render", "app" or a mod's). */
  after?: string;
  Page: React.ComponentType<{ onBack: () => void }>;
};

/** A line for the wrist face's status, shown instead of PetPlay's own. Surface: `wrist`. */
export type WristStatusContribution = { id: string; text: string };

/** A 1×1 action/toggle tile added to the wrist menu's main face. Surface: `wrist`. */
export type WristButtonContribution = {
  id: string;
  icon: IconName;
  tooltip: string;
  active?: boolean;
  onClick?: () => void;
};

/** A button in the strip under the VR keyboard's keys. Surface: `webxr`. */
export type KeyboardButtonContribution = {
  id: string;
  icon: IconName;
  tooltip: string;
  active?: boolean;
  label?: string | null;
  fill?: number | null;
  onPress: (pressed: boolean) => void;
};

/** Any React Three Fiber subtree mounted directly into the 3D scene (`scene.tsx`). */
export type SceneOverlayContribution = { id: string; Component: React.ComponentType };

/**
 * Text at a place in the scene, drawn by the Toaster mod. `position` may be a function, asked
 * every frame, for something that moves; `null` hides it. Stays until removed. From another actor,
 * use `showSpatialMessage` (`classes/toaster.ts`).
 */
export type SpatialMessageContribution = Omit<SpatialMessage, "position" | "seconds"> & {
  position: Vec3 | (() => Vec3 | null);
};

export const settingsCategories = createRegistry<SettingsCategoryContribution>();
export const wristPages = createRegistry<WristPageContribution>();
export const wristStatus = createRegistry<WristStatusContribution>();
export const wristButtons = createRegistry<WristButtonContribution>();
export const keyboardButtons = createRegistry<KeyboardButtonContribution>();
export const sceneOverlays = createRegistry<SceneOverlayContribution>();
export const spatialMessages = createRegistry<SpatialMessageContribution>();

let modHotVersion = 0;
const modHotListeners = new Set<() => void>();

/** Bumps the mod UI remount epoch after an in-place hot patch so React re-runs hooks/memos. */
export function bumpModHotVersion(): number {
  modHotVersion++;
  for (const page of settingsCategories.get()) {
    page.hotVersion = modHotVersion;
    // Out and back in makes the settings window draw again; the entry stays the same object,
    // which its removal goes by.
    settingsCategories.set({ ...page });
    settingsCategories.set(page);
  }
  for (const listener of [...modHotListeners]) listener();
  return modHotVersion;
}

export function useModHotVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      modHotListeners.add(listener);
      return () => modHotListeners.delete(listener);
    },
    () => modHotVersion,
  );
}
