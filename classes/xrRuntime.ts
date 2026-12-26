/**
 * Which VR runtime this PetPlay presents through: SteamVR (OpenVR), or an OpenXR one (WiVRn,
 * Monado); `xrRuntimeChoice.ts` decides. Kept in the environment because actors in worker processes
 * need it before their first message, and only the environment reaches them.
 */
const ENV = "PETPLAY_XR_RUNTIME";

/** Always set, also for SteamVR: a restarted PetPlay inherits the previous one's environment. */
export function selectXrRuntime(runtime: "steamvr" | "openxr"): void {
  Deno.env.set(ENV, runtime);
}

/** No SteamVR overlays exist: what they would show, the renderer draws in the scene. */
export function usesOpenXr(): boolean {
  return Deno.env.get(ENV) === "openxr";
}
