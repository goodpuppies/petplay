/**
 * One colour multiplied into every OpenVR overlay this worker owns (`SetOverlayColor`): PetPlay's
 * brightness, and optionally its colour cast. The compositor applies it, so nothing is redrawn and
 * the overlay's opacity stays as it is.
 *
 * Module state is per isolate. Whoever decides the tint (`mods/utilities/ambient-brightness/`) sends
 * `SETOVERLAYTINT` to each actor that owns overlays (`OVERLAY_TINT_ACTORS`), and keeps sending it:
 * overlays return to normal when it goes silent, so a dead sender never leaves PetPlay dark.
 */
import type { OverlayHandle } from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";

export type OverlayTint = readonly [number, number, number];

/** The names of the actors that own overlays and handle `SETOVERLAYTINT`. */
export const OVERLAY_TINT_ACTORS: readonly string[] = [
  "overlay_renderer",
  "display_overlay_host",
  "localWindowOverlay",
  "remoteMedia",
];

/** Without a new `SETOVERLAYTINT` for this long, overlays go back to untinted. */
export const OVERLAY_TINT_HOLD_MS = 10_000;

type TintApi = {
  SetOverlayColor(handle: OverlayHandle, red: number, green: number, blue: number): number;
};

const WHITE: OverlayTint = [1, 1, 1];
/** Each overlay's own colour, which the tint multiplies. */
const overlays = new Map<OverlayHandle, { api: TintApi; color: OverlayTint }>();
let tint: OverlayTint = WHITE;
let expiry: ReturnType<typeof setTimeout> | null = null;

/**
 * Sets an overlay's own colour, and tints it from now on. Returns the `EVROverlayError`. Overlays
 * need no removal here: one that is destroyed is dropped when it refuses its next tint.
 */
export function setTintedOverlayColor(
  api: TintApi,
  handle: OverlayHandle,
  color: OverlayTint = WHITE,
): number {
  overlays.set(handle, { api, color: [color[0], color[1], color[2]] });
  return api.SetOverlayColor(handle, color[0] * tint[0], color[1] * tint[1], color[2] * tint[2]);
}

/** Tints every overlay here. Channels are 0..1 multipliers. */
export function setOverlayTint(next: OverlayTint): { overlays: number } {
  if (
    !Array.isArray(next) || next.length !== 3 ||
    !next.every((c) => typeof c === "number" && c >= 0 && c <= 1)
  ) throw new Error(`Invalid overlay tint ${JSON.stringify(next)}`);
  if (expiry !== null) clearTimeout(expiry);
  expiry = null;
  apply(next);
  if (next.some((c) => c !== 1)) {
    expiry = setTimeout(() => apply(WHITE), OVERLAY_TINT_HOLD_MS);
    Deno.unrefTimer(expiry as unknown as number);
  }
  return { overlays: overlays.size };
}

/** Forgets every overlay, before the OpenVR runtime they belong to shuts down. */
export function forgetTintedOverlays(): void {
  overlays.clear();
}

function apply(next: OverlayTint): void {
  if (next.every((c, i) => c === tint[i])) return;
  tint = [next[0], next[1], next[2]];
  for (const [handle, { api, color }] of overlays) {
    const error = api.SetOverlayColor(
      handle,
      color[0] * tint[0],
      color[1] * tint[1],
      color[2] * tint[2],
    );
    if (error !== 0) overlays.delete(handle);
  }
}
