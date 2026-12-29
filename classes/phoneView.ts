import { usesOpenXr } from "./xrRuntime.ts";

/**
 * Whether the scene is only seen and touched on a phone's screen. The headset and controllers that
 * PetPlay simulates without VR then stay for what hangs on them (the wrist menu, notices), but point
 * at nothing. `PETPLAY_PHONE_VIEW=1` shows the same on a PC.
 */
export function isPhoneView(): boolean {
  if (typeof Deno === "undefined") return false;
  return Deno.env.get("PETPLAY_PHONE_VIEW") === "1" ||
    (Deno.build.os === "android" && !usesOpenXr());
}
