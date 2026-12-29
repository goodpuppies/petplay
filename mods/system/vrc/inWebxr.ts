/** Runs in `webxr`: the instance menu, and the wrist button's message to open and close it. */
import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { InstanceMenuOverlay } from "./instanceMenu.tsx";
import { INSTANCE_MENU_CHANNEL, setInstanceMenuOpen, toggleInstanceMenu } from "./instanceMenuStore.ts";

export default function inWebxr() {
  const removals = [
    onModMessage(INSTANCE_MENU_CHANNEL, () => toggleInstanceMenu()),
    sceneOverlays.set({ id: "vrc-instance-menu", Component: InstanceMenuOverlay }),
  ];
  return () => {
    setInstanceMenuOpen(false);
    for (const remove of removals) remove();
  };
}
