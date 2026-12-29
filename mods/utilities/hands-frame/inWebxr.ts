import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { HandsFrame } from "./overlay.tsx";
import { PictureWindows } from "./pictureWindows.tsx";

export default function inWebxr() {
  const undo = [
    sceneOverlays.set({ id: "hands-frame", Component: HandsFrame }),
    sceneOverlays.set({ id: "hands-frame-pictures", Component: PictureWindows }),
  ];
  return () => undo.forEach((remove) => remove());
}
