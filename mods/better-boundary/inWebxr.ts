import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { BetterBoundaryOverlay } from "./overlay.tsx";

export default function inWebxr() {
  return sceneOverlays.set({
    id: "better-boundary",
    Component: BetterBoundaryOverlay,
  });
}
