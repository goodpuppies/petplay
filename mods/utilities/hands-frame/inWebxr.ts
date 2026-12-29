import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { HandsFrame } from "./overlay.tsx";

export default function inWebxr() {
  return sceneOverlays.set({ id: "hands-frame", Component: HandsFrame });
}
