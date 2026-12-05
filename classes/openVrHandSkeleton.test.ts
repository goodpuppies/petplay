import { assertAlmostEquals, assertEquals } from "@std/assert";
import {
  computePinchStrengthFromJoints,
  convertOpenVrSkeletonToWebXrJoints,
  DEFAULT_WEBXR_HAND_JOINT_RADII,
  isHandTrackingControllerType,
  OPENVR_BONE_TRANSFORM_BYTES,
  OPENVR_SKELETON_BONE_COUNT,
  WEBXR_HAND_JOINT_COUNT,
  WEBXR_HAND_JOINTS,
} from "./openVrHandSkeleton.ts";

function identityMat4(): Float32Array {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

function writeBone(
  view: DataView,
  boneIndex: number,
  pos: [number, number, number],
  quatWxyz: [number, number, number, number],
): void {
  const off = boneIndex * OPENVR_BONE_TRANSFORM_BYTES;
  view.setFloat32(off + 0, pos[0], true);
  view.setFloat32(off + 4, pos[1], true);
  view.setFloat32(off + 8, pos[2], true);
  view.setFloat32(off + 12, 1, true);
  view.setFloat32(off + 16, quatWxyz[0], true);
  view.setFloat32(off + 20, quatWxyz[1], true);
  view.setFloat32(off + 24, quatWxyz[2], true);
  view.setFloat32(off + 28, quatWxyz[3], true);
}

Deno.test("hand-tracking controller type recognition", () => {
  assertEquals(isHandTrackingControllerType("svl_hand_interaction_augmented"), true);
  assertEquals(isHandTrackingControllerType("hand_interaction_ext"), true);
  assertEquals(isHandTrackingControllerType("oculus_touch"), false);
  assertEquals(isHandTrackingControllerType("knuckles"), false);
  assertEquals(isHandTrackingControllerType(null), false);
});

Deno.test("WebXR joint tables have 25 positive radii", () => {
  assertEquals(WEBXR_HAND_JOINTS.length, WEBXR_HAND_JOINT_COUNT);
  assertEquals(DEFAULT_WEBXR_HAND_JOINT_RADII.length, WEBXR_HAND_JOINT_COUNT);
  for (const r of DEFAULT_WEBXR_HAND_JOINT_RADII) {
    assertEquals(r > 0, true);
  }
});

Deno.test("convertOpenVrSkeletonToWebXrJoints maps positions and basis axes", () => {
  const buf = new ArrayBuffer(OPENVR_SKELETON_BONE_COUNT * OPENVR_BONE_TRANSFORM_BYTES);
  const view = new DataView(buf);
  for (let i = 0; i < OPENVR_SKELETON_BONE_COUNT; i++) {
    writeBone(view, i, [0, 0, 0], [1, 0, 0, 0]);
  }
  // Put wrist (bone 1) at (0.1, 0.2, 0.3) and index tip (bone 10 -> joint 9) at (0.4, 0.5, 0.6)
  writeBone(view, 1, [0.1, 0.2, 0.3], [1, 0, 0, 0]);
  writeBone(view, 10, [0.4, 0.5, 0.6], [1, 0, 0, 0]);

  const world = identityMat4();
  world[12] = 1.0;
  world[13] = 2.0;
  world[14] = 3.0;

  const leftOut = new Float32Array(WEBXR_HAND_JOINT_COUNT * 16);
  convertOpenVrSkeletonToWebXrJoints(world, view, "left", leftOut);

  // Wrist world translation
  assertAlmostEquals(leftOut[12]!, 1.1, 1e-5);
  assertAlmostEquals(leftOut[13]!, 2.2, 1e-5);
  assertAlmostEquals(leftOut[14]!, 3.3, 1e-5);
  // Left basis: WebXR -Z (negated col 2) points along OpenVR +X (1, 0, 0)
  assertAlmostEquals(-leftOut[8]!, 1, 1e-5);
  assertAlmostEquals(-leftOut[9]!, 0, 1e-5);
  assertAlmostEquals(-leftOut[10]!, 0, 1e-5);

  // Index tip (joint 9) world translation
  assertAlmostEquals(leftOut[9 * 16 + 12]!, 1.4, 1e-5);
  assertAlmostEquals(leftOut[9 * 16 + 13]!, 2.5, 1e-5);
  assertAlmostEquals(leftOut[9 * 16 + 14]!, 3.6, 1e-5);

  const rightOut = new Float32Array(WEBXR_HAND_JOINT_COUNT * 16);
  convertOpenVrSkeletonToWebXrJoints(world, view, "right", rightOut);
  // Right basis: WebXR -Z (negated col 2) points along OpenVR -X (-1, 0, 0)
  assertAlmostEquals(-rightOut[8]!, -1, 1e-5);
  assertAlmostEquals(-rightOut[9]!, 0, 1e-5);
  assertAlmostEquals(-rightOut[10]!, 0, 1e-5);
});

Deno.test("computePinchStrengthFromJoints interpolates thumb-index tip distance", () => {
  const joints = new Float32Array(WEBXR_HAND_JOINT_COUNT * 16);
  // Thumb tip (4) at origin, index tip (9) at 0.01m -> 1.0
  joints[9 * 16 + 12] = 0.01;
  assertEquals(computePinchStrengthFromJoints(joints), 1);
  // Far apart -> 0.0
  joints[9 * 16 + 12] = 0.08;
  assertEquals(computePinchStrengthFromJoints(joints), 0);
});
