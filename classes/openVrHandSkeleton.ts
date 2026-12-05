/**
 * Conversion from OpenVR 31-bone skeletal data (`IVRInput::GetSkeletalBoneData`
 * in `VRSkeletalTransformSpace_Model`) to WebXR's 25-joint `XRHandJoint`
 * world-space matrices and radii.
 *
 * Allocation-free on the hot per-frame path.
 */

export const OPENVR_SKELETON_BONE_COUNT = 31;
export const OPENVR_BONE_TRANSFORM_BYTES = 32;
export const WEBXR_HAND_JOINT_COUNT = 25;

/** Canonical WebXR `XRHandJoint` order (matches OpenVR bones `1..25`). */
export const WEBXR_HAND_JOINTS = [
  "wrist",
  "thumb-metacarpal",
  "thumb-phalanx-proximal",
  "thumb-phalanx-distal",
  "thumb-tip",
  "index-finger-metacarpal",
  "index-finger-phalanx-proximal",
  "index-finger-phalanx-intermediate",
  "index-finger-phalanx-distal",
  "index-finger-tip",
  "middle-finger-metacarpal",
  "middle-finger-phalanx-proximal",
  "middle-finger-phalanx-intermediate",
  "middle-finger-phalanx-distal",
  "middle-finger-tip",
  "ring-finger-metacarpal",
  "ring-finger-phalanx-proximal",
  "ring-finger-phalanx-intermediate",
  "ring-finger-phalanx-distal",
  "ring-finger-tip",
  "pinky-finger-metacarpal",
  "pinky-finger-phalanx-proximal",
  "pinky-finger-phalanx-intermediate",
  "pinky-finger-phalanx-distal",
  "pinky-finger-tip",
] as const;

export type WebXrHandJointName = (typeof WEBXR_HAND_JOINTS)[number];

/** Parent joint index for each of the 25 WebXR joints (`-1` for `wrist`), for bone-segment visuals. */
export const WEBXR_HAND_JOINT_PARENTS: readonly number[] = [
  -1, // 0: wrist
  0, 1, 2, 3, // 1..4: thumb
  0, 5, 6, 7, 8, // 5..9: index
  0, 10, 11, 12, 13, // 10..14: middle
  0, 15, 16, 17, 18, // 15..19: ring
  0, 20, 21, 22, 23, // 20..24: pinky
];

/**
 * Default anatomical joint radii (metres) matching Quest / IWER `relaxedHandPose`.
 * OpenVR's skeletal API does not report per-joint radii, while WebXR `fillJointRadii`
 * requires positive radii for every tracked joint.
 */
export const DEFAULT_WEBXR_HAND_JOINT_RADII = new Float32Array([
  0.0215, // wrist
  0.0194, 0.0123, 0.0098, 0.0088, // thumb
  0.0212, 0.0103, 0.0085, 0.0076, 0.0066, // index
  0.0205, 0.0102, 0.0084, 0.0076, 0.0066, // middle
  0.0190, 0.0093, 0.0076, 0.0069, 0.0059, // ring
  0.0176, 0.0087, 0.0070, 0.0065, 0.0055, // pinky
]);

const latestHandRawMatrices: { left: Float32Array | null; right: Float32Array | null } = {
  left: null,
  right: null,
};

/** Publish the worker's latest raw tracked-device matrix for `hand` (matches `overlay_renderer` `${hand}-ray`). */
export function setLatestHandRawMatrix(hand: "left" | "right", matrix: Float32Array | null): void {
  latestHandRawMatrices[hand] = matrix;
}

/** Read the worker's latest raw tracked-device matrix for `hand`, or `null` when unavailable. */
export function getLatestHandRawMatrix(hand: "left" | "right"): Float32Array | null {
  return latestHandRawMatrices[hand];
}

/** Controller types that represent native optical hand-tracking devices in SteamVR. */
export function isHandTrackingControllerType(controllerType: string | null | undefined): boolean {
  if (!controllerType) return false;
  const lower = controllerType.toLowerCase();
  return lower === "svl_hand_interaction_augmented" ||
    lower === "hand_interaction_ext" ||
    lower.includes("hand_interaction") ||
    lower.includes("hand_tracking");
}

/**
 * Basis-change quaternions `(x, y, z, w)` that rotate an OpenVR model-space bone
 * orientation into WebXR Hand Input joint orientation (`-Z` distal, `+Y` dorsal, `+X` right).
 *
 * - Left hand fingers: OpenVR `+X` → WebXR `-Z`, OpenVR `-Y` → WebXR `+Y`, OpenVR `-Z` → WebXR `+X`.
 *   Matrix columns `[xrX, xrY, xrZ]` in OpenVR frame: `[(0,0,-1), (0,-1,0), (-1,0,0)]`.
 * - Right hand fingers: OpenVR `-X` → WebXR `-Z`, OpenVR `+Y` → WebXR `+Y`, OpenVR `-Z` → WebXR `+X`.
 *   Matrix columns `[xrX, xrY, xrZ]` in OpenVR frame: `[(0,0,-1), (0,1,0), (1,0,0)]`.
 */
const INV_SQRT2 = Math.SQRT1_2;
// Quat for M_left = [[0,0,-1],[0,-1,0],[-1,0,0]]: 180° around (1/√2, 0, -1/√2)
const LEFT_FINGER_BASIS_Q: readonly [number, number, number, number] = [
  INV_SQRT2,
  0,
  -INV_SQRT2,
  0,
];
// Quat for M_right = [[0,0,1],[0,1,0],[-1,0,0]]: +90° around +Y
const RIGHT_FINGER_BASIS_Q: readonly [number, number, number, number] = [
  0,
  INV_SQRT2,
  0,
  INV_SQRT2,
];

/**
 * Converts 31 OpenVR `VRBoneTransform_t` entries (in `VRSkeletalTransformSpace_Model`)
 * into 25 column-major 4×4 WebXR joint world matrices in `outJointMatrices` (length >= 400).
 *
 * @param rawHandWorldMatrix Column-major 4×4 matrix of the hand's raw tracked device pose
 *   (`worldFromRawDevice`), NOT the tip-offset pose.
 * @param boneView DataView over `31 * 32` bytes of `VRBoneTransform_t`
 *   (`position: float[4]`, `orientation: { w, x, y, z }`).
 * @param handedness `"left"` or `"right"`.
 * @param outJointMatrices Preallocated `Float32Array(25 * 16)` receiving column-major 4×4 matrices.
 */
export function convertOpenVrSkeletonToWebXrJoints(
  rawHandWorldMatrix: Float32Array,
  boneView: DataView,
  handedness: "left" | "right",
  outJointMatrices: Float32Array,
): void {
  const [bx, by, bz, bw] = handedness === "left" ? LEFT_FINGER_BASIS_Q : RIGHT_FINGER_BASIS_Q;

  // Parent world matrix (column-major)
  const w00 = rawHandWorldMatrix[0]!, w10 = rawHandWorldMatrix[1]!, w20 = rawHandWorldMatrix[2]!;
  const w01 = rawHandWorldMatrix[4]!, w11 = rawHandWorldMatrix[5]!, w21 = rawHandWorldMatrix[6]!;
  const w02 = rawHandWorldMatrix[8]!, w12 = rawHandWorldMatrix[9]!, w22 = rawHandWorldMatrix[10]!;
  const w03 = rawHandWorldMatrix[12]!, w13 = rawHandWorldMatrix[13]!, w23 = rawHandWorldMatrix[14]!;

  for (let jointIndex = 0; jointIndex < WEBXR_HAND_JOINT_COUNT; jointIndex++) {
    // OpenVR bone 0 is root; bones 1..25 correspond 1-to-1 to WebXR joints 0..24.
    const byteOffset = (jointIndex + 1) * OPENVR_BONE_TRANSFORM_BYTES;
    const px = boneView.getFloat32(byteOffset + 0, true);
    const py = boneView.getFloat32(byteOffset + 4, true);
    const pz = boneView.getFloat32(byteOffset + 8, true);
    // OpenVR HmdQuaternionf_t is (w, x, y, z)
    const ow = boneView.getFloat32(byteOffset + 16, true);
    const ox = boneView.getFloat32(byteOffset + 20, true);
    const oy = boneView.getFloat32(byteOffset + 24, true);
    const oz = boneView.getFloat32(byteOffset + 28, true);

    // Multiply q = q_ovr * q_basis
    let qx = ow * bx + ox * bw + oy * bz - oz * by;
    let qy = ow * by - ox * bz + oy * bw + oz * bx;
    let qz = ow * bz + ox * by - oy * bx + oz * bw;
    let qw = ow * bw - ox * bx - oy * by - oz * bz;

    const lenSq = qx * qx + qy * qy + qz * qz + qw * qw;
    if (lenSq > 1e-12) {
      const invLen = 1 / Math.sqrt(lenSq);
      qx *= invLen;
      qy *= invLen;
      qz *= invLen;
      qw *= invLen;
    } else {
      qx = 0;
      qy = 0;
      qz = 0;
      qw = 1;
    }

    // Local 3x3 rotation matrix from quaternion (column-major: l00..l22)
    const xx = qx * qx, yy = qy * qy, zz = qz * qz;
    const xy = qx * qy, xz = qx * qz, yz = qy * qz;
    const wx = qw * qx, wy = qw * qy, wz = qw * qz;

    const l00 = 1 - 2 * (yy + zz);
    const l10 = 2 * (xy + wz);
    const l20 = 2 * (xz - wy);

    const l01 = 2 * (xy - wz);
    const l11 = 1 - 2 * (xx + zz);
    const l21 = 2 * (yz + wx);

    const l02 = 2 * (xz + wy);
    const l12 = 2 * (yz - wx);
    const l22 = 1 - 2 * (xx + yy);

    // Out = worldFromRaw * local
    const out = jointIndex * 16;
    outJointMatrices[out + 0] = w00 * l00 + w01 * l10 + w02 * l20;
    outJointMatrices[out + 1] = w10 * l00 + w11 * l10 + w12 * l20;
    outJointMatrices[out + 2] = w20 * l00 + w21 * l10 + w22 * l20;
    outJointMatrices[out + 3] = 0;

    outJointMatrices[out + 4] = w00 * l01 + w01 * l11 + w02 * l21;
    outJointMatrices[out + 5] = w10 * l01 + w11 * l11 + w12 * l21;
    outJointMatrices[out + 6] = w20 * l01 + w21 * l11 + w22 * l21;
    outJointMatrices[out + 7] = 0;

    outJointMatrices[out + 8] = w00 * l02 + w01 * l12 + w02 * l22;
    outJointMatrices[out + 9] = w10 * l02 + w11 * l12 + w12 * l22;
    outJointMatrices[out + 10] = w20 * l02 + w21 * l12 + w22 * l22;
    outJointMatrices[out + 11] = 0;

    outJointMatrices[out + 12] = w00 * px + w01 * py + w02 * pz + w03;
    outJointMatrices[out + 13] = w10 * px + w11 * py + w12 * pz + w13;
    outJointMatrices[out + 14] = w20 * px + w21 * py + w22 * pz + w23;
    outJointMatrices[out + 15] = 1;
  }
}

/**
 * Computes a normalized pinch strength `[0, 1]` from `thumb-tip` (joint 4) and
 * `index-finger-tip` (joint 9) world positions as a fallback when SteamVR analog
 * pinch is unavailable.
 */
export function computePinchStrengthFromJoints(
  jointMatrices: Float32Array,
  closeDistMeters = 0.018,
  openDistMeters = 0.055,
): number {
  const tx = jointMatrices[4 * 16 + 12]!;
  const ty = jointMatrices[4 * 16 + 13]!;
  const tz = jointMatrices[4 * 16 + 14]!;
  const ix = jointMatrices[9 * 16 + 12]!;
  const iy = jointMatrices[9 * 16 + 13]!;
  const iz = jointMatrices[9 * 16 + 14]!;
  const dist = Math.hypot(ix - tx, iy - ty, iz - tz);
  if (dist <= closeDistMeters) return 1;
  if (dist >= openDistMeters) return 0;
  return 1 - (dist - closeDistMeters) / (openDistMeters - closeDistMeters);
}
