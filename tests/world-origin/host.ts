/** Stands in for the OSC link, the headset and webxr around a real `worldOrigin.ts`. */
import { actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import type { VrcOriginSample } from "../../mods/system/vrc/origin/solver.ts";

let samples: VrcOriginSample[] = [];
const origins: boolean[] = [];

new PostMan(actorState({ name: "worldOriginTestHost" }), {
  /** The worn avatar's GPS says this, or nothing with null. */
  GPS: (position: [number, number, number] | null) => {
    const t = performance.timeOrigin + performance.now();
    samples = position
      ? [{ t, pose: { source: "petplay-origin-v2", position, yawRad: 0 } }]
      : [];
    return true;
  },
  /** Every `WORLDORIGIN` so far: true for a position, false for "no world". */
  ORIGINS: () => origins,
  WORLDORIGIN: (payload: unknown) => {
    origins.push(payload != null);
  },
  GETORIGINSAMPLES: (payload: { sinceMs?: number } | null) =>
    samples.filter((sample) => sample.t > (payload?.sinceMs ?? 0)),
  GETCOORDINATE: () => ({}),
  GETAVATARHEIGHT: () => ({ eyeHeight: 1.6 }),
  WATCHAVATAR: () => true,
  GETHMDPOSITION: () => ({
    bPoseIsValid: true,
    mDeviceToAbsoluteTracking: { m: [[1, 0, 0, 0], [0, 1, 0, 1.7], [0, 0, 1, 0]] },
    vVelocity: { v: [0, 0, 0] },
    vAngularVelocity: { v: [0, 0, 0] },
  }),
});
