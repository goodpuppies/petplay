/**
 * Loaded into `webxr`: prefixes every toast's title with "[example]" while the mod is on.
 *
 * `patch(moduleUrl, name, hooks)` changes a function of PetPlay's in place: `before` may change
 * the arguments, `after` the result, `replace` the whole call. It returns the removal, which is
 * the cleanup here.
 */
import { patch } from "@petplay/classes/mods/patch.ts";
import type { ToastInput } from "@petplay/classes/environment/toastStore.ts";

export default () =>
  patch(import.meta.resolve("@petplay/classes/environment/toastStore.ts"), "pushToast", {
    before: (call) => {
      const input = call.args[0] as ToastInput;
      call.args[0] = { ...input, title: `[example] ${input.title}` };
    },
  });
