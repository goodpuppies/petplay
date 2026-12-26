import type { HudMessage } from "@petplay/classes/toasterTypes.ts";

/** The first notice, also one of the samples in the settings. */
export const TOASTER_LOADED: HudMessage = {
  icon: "🍞",
  text: "Toaster loaded",
  sound: new URL("./sounds/toaster.wav", import.meta.url).href,
};
