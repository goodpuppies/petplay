/**
 * Per-hand ray hit override reported by `overlayRenderOwner`'s `OverlayRayArbiter`
 * when a controller ray is focused on a secondary IR actor (e.g. `settingsUi`).
 *
 * Lets `HudPointerRayModel` and `HudPointerCursorModel` in `webxr` render the laser beam
 * and 120 Hz flush cursor dot cleanly on surfaces owned by off-thread UI actors.
 */
import type { ArbiterHand, CursorPlane } from "../overlayRayArbiter.ts";

export type ExternalRayHit = {
  sourceId: string;
  distance: number;
  cursorPlane: CursorPlane | null;
};

const hits: Record<ArbiterHand, ExternalRayHit | null> = {
  left: null,
  right: null,
};

export function setExternalRayFocus(hand: ArbiterHand, hit: ExternalRayHit | null): void {
  hits[hand] = hit;
}

export function getExternalRayFocus(hand: ArbiterHand): ExternalRayHit | null {
  return hits[hand];
}
