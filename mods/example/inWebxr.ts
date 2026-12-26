/**
 * Loaded into the `webxr` worker by `mod.loadInto`: its default export runs there, and the
 * function it returns runs when the mod is turned off.
 *
 * It imports PetPlay's toast store through `@petplay/`, which gives it the same module instance
 * PetPlay uses, so the toast appears in the headset. It also keeps that module, and where this
 * file was loaded from, on `globalThis` for the release smoke test.
 */
import * as toastStore from "@petplay/classes/environment/toastStore.ts";
import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { ExampleOverlay } from "./exampleOverlay.tsx";

const example = globalThis as {
  __exampleMod?: { toastStore: typeof toastStore; from: string };
};

export default function inWebxr() {
  const toast = toastStore.pushToast({ title: "Example mod loaded", hud: {} });
  const removeOverlay = sceneOverlays.set({ id: "example", Component: ExampleOverlay });
  example.__exampleMod = { toastStore, from: import.meta.url };
  return () => {
    removeOverlay();
    toastStore.toastQueue.dismiss(toast.id);
    delete example.__exampleMod;
  };
}
