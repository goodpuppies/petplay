import { useSyncExternalStore } from "react";
import { getControllerModel, type LaserHand, subscribeLaserOffsets } from "./laserOffset.ts";

export function isDesktopDrivenModel(model: string | null): boolean {
  // OpenVR reports driver render models as `{petplay}petplay_touch_hidden_left`.
  return model?.includes("petplay_touch_hidden_") ?? false;
}

/** Is this hand's controller driven by the lab's 2D controller (a mouse)? */
export function useDesktopDriven(hand: LaserHand): boolean {
  return useSyncExternalStore(
    subscribeLaserOffsets,
    () => isDesktopDrivenModel(getControllerModel(hand)),
  );
}
