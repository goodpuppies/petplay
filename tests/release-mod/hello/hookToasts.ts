/** Runs inside `webxr`: prefixes every toast's title until the mod is turned off. */
import { patch } from "@petplay/classes/mods/patch.ts";
import type { ToastInput } from "@petplay/classes/environment/toastStore.ts";

export default () =>
  patch(import.meta.resolve("@petplay/classes/environment/toastStore.ts"), "pushToast", {
    before: (call) => {
      const input = call.args[0] as ToastInput;
      call.args[0] = { ...input, title: `[hello] ${input.title}` };
    },
  });
