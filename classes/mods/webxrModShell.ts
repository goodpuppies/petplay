/**
 * The shell's side of mods, in the `webxr` actor, which owns PetPlay's chrome.
 *
 * The settings window is drawn in one of two workers: the settings UI actor (VR, split UI) or
 * `webxr`'s own scene. A page a mod adds goes to both, and to a settings UI actor started later
 * (`replayModShell`), so mods never need to know which one is in use.
 *
 * Similarly, wrist menu buttons added by mods go to both `webxr`'s local `wristButtons` registry
 * and `chromeUi` (`replayModChrome`), with clicks routed back to `webxr` to dispatch to the mod's
 * target actor.
 *
 * `webxr` also owns the settings file, so it tells the mod manager when `userMods`, `disabledMods`,
 * or `extraModPaths` changes.
 */
import { PostMan } from "../../submodules/stageforge/mod.ts";
import { getSetting, subscribeSettings } from "../settings.ts";
import type {
  KeyboardButtonPress,
  ModKeyboardButtonRequest,
  ModKeyboardButtonStateRequest,
  ModSettingsPageRequest,
  ModWristButtonActiveRequest,
  ModWristButtonRequest,
  ModWristButtonSnapshot,
} from "./mod.ts";
import { keyboardButtons, wristButtons } from "./contributions.ts";
import { addModSettingsPage, modTargetHandlers, onModGone, watchHost } from "./modTargets.ts";
import { typeLikeSceneKeyboard } from "../environment/keyboard/keyboardFocus.ts";
import { getModStates, type ModStates, setModStates } from "./modStates.ts";

const pages: ModSettingsPageRequest[] = [];
const buttons: Array<ModWristButtonRequest & { active: boolean }> = [];
const localButtonCleanups = new Map<string, () => void>();
let manager: string | null = null;
let lastModSettings = "";
let chromeUiGetter: () => string | null = () => null;

function buttonSnapshots(): ModWristButtonSnapshot[] {
  return buttons.map((b) => ({
    id: b.spec.id,
    icon: b.spec.icon,
    tooltip: b.spec.tooltip,
    active: b.active,
  }));
}

async function dispatchWristButtonClick(id: string): Promise<boolean> {
  const entry = buttons.find((b) => b.spec.id === id);
  if (!entry) return false;
  const target = (await PostMan.find(entry.spec.target)) ?? entry.spec.target;
  if (!target) return false;
  PostMan.PostMessage({
    target,
    type: entry.spec.type,
    payload: entry.spec.payload ?? null,
  });
  return true;
}

function syncLocalWristButtons(): void {
  for (const cleanup of localButtonCleanups.values()) cleanup();
  localButtonCleanups.clear();
  for (const b of buttons) {
    const id = b.spec.id;
    localButtonCleanups.set(
      id,
      wristButtons.set({
        id,
        icon: b.spec.icon,
        tooltip: b.spec.tooltip,
        active: b.active,
        onClick: () => void dispatchWristButtonClick(id),
      }),
    );
  }
}

function syncChromeWristButtons(): void {
  const target = chromeUiGetter();
  if (!target) return;
  PostMan.PostMessage({
    target,
    type: "SYNCMODWRISTBUTTONS",
    payload: buttonSnapshots(),
  });
}

/** Which mod each keyboard button belongs to. */
const keyboardButtonOwners = new Map<string, string>();

function addKeyboardButton({ owner, host, spec }: ModKeyboardButtonRequest): void {
  watchHost(owner, host);
  const { id, icon, tooltip } = spec;
  // Press and release go out in the order they happened, however long finding the actor takes.
  let sending: Promise<unknown> = Promise.resolve();
  const onPress = (pressed: boolean) => {
    sending = sending.then(async () => {
      const target = (await PostMan.find(spec.target)) ?? spec.target;
      const payload: KeyboardButtonPress = { id, pressed };
      PostMan.PostMessage({ target, type: spec.type, payload });
    }).catch(() => {});
  };
  keyboardButtons.set({ id, icon, tooltip, onPress });
  keyboardButtonOwners.set(id, owner);
}

// A stopped mod's pages and wrist buttons are removed and not replayed to workers started later.
onModGone((owner) => {
  for (let i = pages.length - 1; i >= 0; i--) {
    if (pages[i].owner === owner) pages.splice(i, 1);
  }
  let buttonsChanged = false;
  for (let i = buttons.length - 1; i >= 0; i--) {
    if (buttons[i].owner === owner) {
      buttons.splice(i, 1);
      buttonsChanged = true;
    }
  }
  for (const [id, buttonOwner] of keyboardButtonOwners) {
    if (buttonOwner !== owner) continue;
    // `set` returns the removal of the entry it is given.
    const entry = keyboardButtons.get().find((b) => b.id === id);
    if (entry) keyboardButtons.set(entry)();
    keyboardButtonOwners.delete(id);
  }
  if (buttonsChanged) {
    syncLocalWristButtons();
    syncChromeWristButtons();
  }
});

export function modManagerTarget(): string | null {
  return manager;
}

/**
 * Handlers for `webxr`'s PostMan table. `settingsUi` and `chromeUi` read the current split-UI
 * actors. Each returns a value: stageforge sends no reply for `undefined`.
 */
export function webxrModHandlers(
  settingsUi: () => string | null,
  chromeUi: () => string | null = () => null,
) {
  chromeUiGetter = chromeUi;
  const forwardSettings = async (type: string, payload: unknown) => {
    const target = settingsUi();
    if (target) await PostMan.PostMessage({ target, type, payload }, true);
  };
  return {
    ...modTargetHandlers,
    MODADDSETTINGSPAGE: async (payload: ModSettingsPageRequest) => {
      await addModSettingsPage(payload);
      pages.push(payload);
      await forwardSettings("MODADDSETTINGSPAGE", payload);
      return true;
    },
    MODADDWRISTBUTTON: (payload: ModWristButtonRequest) => {
      watchHost(payload.owner, payload.host);
      const idx = buttons.findIndex((b) => b.spec.id === payload.spec.id);
      const entry = { ...payload, active: Boolean(payload.spec.active) };
      if (idx >= 0) buttons[idx] = entry;
      else buttons.push(entry);
      syncLocalWristButtons();
      syncChromeWristButtons();
      return true;
    },
    MODSETWRISTBUTTONACTIVE: (payload: ModWristButtonActiveRequest) => {
      const entry = buttons.find((b) => b.spec.id === payload?.id);
      if (!entry) return false;
      if (entry.active !== Boolean(payload.active)) {
        entry.active = Boolean(payload.active);
        syncLocalWristButtons();
        syncChromeWristButtons();
      }
      return true;
    },
    MODADDKEYBOARDBUTTON: (payload: ModKeyboardButtonRequest) => {
      addKeyboardButton(payload);
      return true;
    },
    MODSETKEYBOARDBUTTON: (payload: ModKeyboardButtonStateRequest) => {
      const entry = keyboardButtons.get().find((b) => b.id === payload?.id);
      if (!entry) return false;
      keyboardButtons.set({ ...entry, ...payload.state });
      return true;
    },
    /** From `typeText`: into whatever has the VR keyboard. */
    TYPETEXT: (payload: { text: string; over?: string }) =>
      typeLikeSceneKeyboard({
        kind: "text",
        text: String(payload?.text ?? ""),
        over: String(payload?.over ?? ""),
      }),
    /** From `pressEnter`. */
    PRESSENTER: () => typeLikeSceneKeyboard({ kind: "key", scanCode: 0x1c, scanCodeHex: "1C" }),
    MODWRISTBUTTONCLICK: async (payload: { id: string }) => {
      return await dispatchWristButtonClick(payload?.id ?? "");
    },
    /** From the mod manager: kept here and passed on to the settings UI actor. */
    MODSTATES: async (payload: ModStates) => {
      setModStates(payload);
      await forwardSettings("MODSTATES", payload);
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

/** Sends every wrist button added so far to a chrome UI actor that has just started. */
export async function replayModChrome(target: string): Promise<void> {
  if (buttons.length === 0) return;
  await PostMan.PostMessage({
    target,
    type: "SYNCMODWRISTBUTTONS",
    payload: buttonSnapshots(),
  }, true);
}

function modSettingsKey(): string {
  return JSON.stringify([
    getSetting("userMods"),
    getSetting("disabledMods"),
    getSetting("extraModPaths"),
  ]);
}

subscribeSettings(() => {
  if (manager == null) return;
  const key = modSettingsKey();
  if (key === lastModSettings) return;
  lastModSettings = key;
  PostMan.PostMessage({
    target: manager,
    type: "SETMODSETTINGS",
    payload: {
      userMods: getSetting("userMods"),
      disabledMods: getSetting("disabledMods"),
      extraModPaths: getSetting("extraModPaths"),
    },
  });
});
