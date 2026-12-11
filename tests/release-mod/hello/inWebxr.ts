/**
 * Runs inside the `webxr` worker. Keeps the toast store module it imported through `@petplay/`,
 * so the smoke test can check it is the same module instance PetPlay itself uses.
 */
import * as toastStore from "@petplay/classes/environment/toastStore.ts";

const hello = globalThis as { __helloMod?: { toastStore: typeof toastStore } };

export default function inWebxr() {
  const toast = toastStore.pushToast({ title: "Hello mod loaded" });
  hello.__helloMod = { toastStore };
  return () => {
    toastStore.toastQueue.dismiss(toast.id);
    delete hello.__helloMod;
  };
}
