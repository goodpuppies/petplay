/**
 * Which VR runtime this PetPlay presents through: SteamVR (OpenVR), or with `--openxr` an OpenXR
 * one (WiVRn, Monado). Kept in the environment because actors in worker processes need it before
 * their first message, and only the environment reaches them.
 */
const ENV = "PETPLAY_XR_RUNTIME";

export function selectOpenXr(): void {
  Deno.env.set(ENV, "openxr");
}

/** No SteamVR overlays exist: what they would show, the renderer draws in the scene. */
export function usesOpenXr(): boolean {
  return Deno.env.get(ENV) === "openxr";
}
