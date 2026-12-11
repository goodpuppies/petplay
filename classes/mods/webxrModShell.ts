/**
 * The shell's side of mods, in the `webxr` actor, which owns PetPlay's chrome.
 *
 * The settings window is drawn in one of two workers: the settings UI actor (VR, split UI) or
 * `webxr`'s own scene. A page a mod adds goes to both, and to a settings UI actor started later
 * (`replayModShell`), so mods never need to know which one is in use.
 *
 * `webxr` also owns the settings file, so it tells the mod manager when `userMods` or `disabledMods` changes.
 */
import { PostMan } from "../../submodules/stageforge/mod.ts";
import { getSetting, subscribeSettings } from "../settings.ts";
import type { ModSettingsPageRequest } from "./mod.ts";
import { addModSettingsPage, modTargetHandlers, onModGone } from "./modTargets.ts";
import { getModStates, type ModStates, setModStates } from "./modStates.ts";

const pages: ModSettingsPageRequest[] = [];
let manager: string | null = null;
let lastModSettings = "";

// A stopped mod's pages are not replayed to a settings UI actor started later. The running one
// watches the mod's host itself.
onModGone((owner) => {
  for (let i = pages.length - 1; i >= 0; i--) {
    if (pages[i].owner === owner) pages.splice(i, 1);
  }
});

export function modManagerTarget(): string | null {
  return manager;
}

/**
 * Handlers for `webxr`'s PostMan table. `settingsUi` reads the current settings UI actor. Each
 * returns a value: stageforge sends no reply for `undefined`.
 */
export function webxrModHandlers(settingsUi: () => string | null) {
  const forward = async (type: string, payload: unknown) => {
    const target = settingsUi();
    if (target) await PostMan.PostMessage({ target, type, payload }, true);
  };
  return {
    ...modTargetHandlers,
    MODADDSETTINGSPAGE: async (payload: ModSettingsPageRequest) => {
      await addModSettingsPage(payload);
      pages.push(payload);
      await forward("MODADDSETTINGSPAGE", payload);
      return true;
    },
    /** From the mod manager: kept here and passed on to the settings UI actor. */
    MODSTATES: async (payload: ModStates) => {
      setModStates(payload);
      await forward("MODSTATES", payload);
      return true;
    },
    /** The mod manager announces itself, to hear about the mod settings. */
    SETMODMANAGER: (id: string) => {
      manager = id;
      lastModSettings = modSettingsKey();
      return true;
    },
  } as const;
}

/** Sends every page added so far to a settings UI actor that has just started. */
export async function replayModShell(target: string): Promise<void> {
  for (const payload of pages) {
    await PostMan.PostMessage({ target, type: "MODADDSETTINGSPAGE", payload }, true);
  }
  await PostMan.PostMessage({ target, type: "MODSTATES", payload: getModStates() }, true);
}

function modSettingsKey(): string {
  return JSON.stringify([getSetting("userMods"), getSetting("disabledMods")]);
}

subscribeSettings(() => {
  if (manager == null) return;
  const key = modSettingsKey();
  if (key === lastModSettings) return;
  lastModSettings = key;
  PostMan.PostMessage({
    target: manager,
    type: "SETMODSETTINGS",
    payload: { userMods: getSetting("userMods"), disabledMods: getSetting("disabledMods") },
  });
});
