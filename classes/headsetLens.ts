/**
 * The headset's own eye lens, as the compositor shows it (`IVRSystem::GetProjectionRaw`), for the
 * scene worker. PetPlay renders through a wider overlay lens of its own, so its XR camera's
 * projection says nothing about what is on screen; head-locked UI sized to the view (the 2D wrist
 * HUD, `wristMenu/desktopHud.tsx`) needs the real one. The webxr actor polls it, since the lab's
 * synthetic eyes change live (`SETDISPLAYEYES`).
 */
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";

/** The left eye's half-angle tangents, all positive; the right eye mirrors left and right. */
export type EyeTangents = { left: number; right: number; up: number; down: number };

let lens: EyeTangents | null = null;
const floats = new Float32Array(4);
const pointers = [0, 1, 2, 3].map((i) =>
  Deno.UnsafePointer.of(floats.subarray(i, i + 1)) as Deno.PointerValue<number>
);

export function getHeadsetLens(): EyeTangents | null {
  return lens;
}

/** Reads the left eye's tangents. OpenVR's "top" is the lower edge, negative like the left one. */
export function pollHeadsetLens(system: OpenVR.IVRSystem): void {
  system.GetProjectionRaw(OpenVR.Eye.Eye_Left, pointers[0], pointers[1], pointers[2], pointers[3]);
  const [l, r, t, b] = floats;
  const next = { left: -l, right: r, up: b, down: -t };
  if (Object.values(next).every((n) => Number.isFinite(n) && n > 0.05)) lens = next;
}
