export type ShadowSceneMeshKind = "torus";

export type ShadowSceneMesh = {
  kind: ShadowSceneMeshKind;
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
  color: [number, number, number, number];
  wireColor?: [number, number, number, number];
};

export type WebXRShadowSceneSnapshot = {
  background: [number, number, number, number];
  floorColor: [number, number, number, number];
  gridColor: [number, number, number, number];
  meshes: ShadowSceneMesh[];
};

export type WebXRShadowRenderPayload = {
  frame: {
    frameCount: number;
    eyeWidth: number;
    eyeHeight: number;
    outputWidth: number;
    outputHeight: number;
    lookRotation: Float32Array;
    viewerPosition: Float32Array;
    viewerQuaternion: Float32Array;
    leftEyePosition: Float32Array;
    leftEyeQuaternion: Float32Array;
    leftEyeViewMatrix: Float32Array;
    leftEyeProjectionMatrix: Float32Array;
    rightEyePosition: Float32Array;
    rightEyeQuaternion: Float32Array;
    rightEyeViewMatrix: Float32Array;
    rightEyeProjectionMatrix: Float32Array;
    halfFovInRadians: number;
    ipdMeters: number;
  };
  scene: WebXRShadowSceneSnapshot;
};

const shadowSceneState: WebXRShadowSceneSnapshot = {
  background: [0, 0, 0, 0],
  floorColor: [18, 30, 42, 96],
  gridColor: [46, 61, 80, 72],
  meshes: [],
};

function cloneMesh(mesh: ShadowSceneMesh): ShadowSceneMesh {
  return {
    kind: mesh.kind,
    position: [...mesh.position] as [number, number, number],
    rotation: [...mesh.rotation] as [number, number, number],
    scale: [...mesh.scale] as [number, number, number],
    color: [...mesh.color] as [number, number, number, number],
    wireColor: mesh.wireColor
      ? [...mesh.wireColor] as [number, number, number, number]
      : undefined,
  };
}

export function updateShadowSceneMesh(
  index: number,
  update: Partial<Omit<ShadowSceneMesh, "kind">> & Pick<ShadowSceneMesh, "kind">,
) {
  const existing = shadowSceneState.meshes[index];
  if (!existing) {
    shadowSceneState.meshes[index] = cloneMesh({
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      color: [255, 255, 255, 255],
      ...update,
    });
    return;
  }

  // Mutated in place: the overlay mirror calls this every frame, and consumers read a copy via
  // `getWebXRShadowSceneSnapshot`, so rebuilding the mesh object graph per frame only fed the GC.
  const position = existing.position;
  if (update.position) {
    position[0] = update.position[0];
    position[1] = update.position[1];
    position[2] = update.position[2];
  }
  const rotation = existing.rotation;
  if (update.rotation) {
    rotation[0] = update.rotation[0];
    rotation[1] = update.rotation[1];
    rotation[2] = update.rotation[2];
  }
  const scale = existing.scale;
  if (update.scale) {
    scale[0] = update.scale[0];
    scale[1] = update.scale[1];
    scale[2] = update.scale[2];
  }
  const color = existing.color;
  if (update.color) {
    color[0] = update.color[0];
    color[1] = update.color[1];
    color[2] = update.color[2];
    color[3] = update.color[3];
  }
  if (update.wireColor) {
    const wireColor = existing.wireColor ?? (existing.wireColor = [0, 0, 0, 0]);
    wireColor[0] = update.wireColor[0];
    wireColor[1] = update.wireColor[1];
    wireColor[2] = update.wireColor[2];
    wireColor[3] = update.wireColor[3];
  }
}

// --- World origin tracking ---------------------------------------------
// The world origin (`WORLDORIGIN`, sent by a mod such as `mods/vrc/worldOrigin.ts`) is an OpenVR
// HmdMatrix34 (row-major, 3x4): the origin of the game world the user is in, in SteamVR absolute
// tracking space. We stash it here so the r3f scene can parent world-anchored objects to it.
//
// Matrix layout kept here is a column-major 16-element array so it can be
// fed directly into THREE.Matrix4.fromArray() / Object3D.matrix.fromArray().

const worldOriginMatrixElements = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);
let worldOriginKnown = false;

export function setWorldOriginFromHmdMatrix34(
  rows: [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
  ],
) {
  // HmdMatrix34 is row-major; THREE.Matrix4.elements is column-major.
  worldOriginMatrixElements[0] = rows[0][0];
  worldOriginMatrixElements[1] = rows[1][0];
  worldOriginMatrixElements[2] = rows[2][0];
  worldOriginMatrixElements[3] = 0;

  worldOriginMatrixElements[4] = rows[0][1];
  worldOriginMatrixElements[5] = rows[1][1];
  worldOriginMatrixElements[6] = rows[2][1];
  worldOriginMatrixElements[7] = 0;

  worldOriginMatrixElements[8] = rows[0][2];
  worldOriginMatrixElements[9] = rows[1][2];
  worldOriginMatrixElements[10] = rows[2][2];
  worldOriginMatrixElements[11] = 0;

  worldOriginMatrixElements[12] = rows[0][3];
  worldOriginMatrixElements[13] = rows[1][3];
  worldOriginMatrixElements[14] = rows[2][3];
  worldOriginMatrixElements[15] = 1;

  worldOriginKnown = true;
}

/** No shared world any more (its source left): back to room space. */
export function clearWorldOrigin(): void {
  worldOriginMatrixElements.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  worldOriginKnown = false;
}

/**
 * Called (at most every 2 ms) before the matrix is read, so a moving origin can be evaluated at
 * frame time rather than when its last update arrived (`webxr.ts` sets it).
 */
let worldOriginRefresh: (() => void) | null = null;
let worldOriginRefreshedAt = 0;

export function setWorldOriginRefresh(refresh: (() => void) | null): void {
  worldOriginRefresh = refresh;
}

export function getWorldOriginMatrixElements(): Float32Array {
  if (worldOriginRefresh) {
    const now = performance.now();
    if (now - worldOriginRefreshedAt > 2) {
      worldOriginRefreshedAt = now;
      worldOriginRefresh();
    }
  }
  return worldOriginMatrixElements;
}

export function isWorldOriginKnown(): boolean {
  return worldOriginKnown;
}

// --- Controller snapshot ------------------------------------------------
// Populated from webxr.ts every poll using the OpenVR-derived pose/trigger
// data. Stored in SteamVR absolute
// tracking space so the r3f scene can mix them with the VRC origin.

export type ShadowControllerHand = "left" | "right";

type ControllerSnapshotSlot = {
  valid: boolean;
  // Column-major 16-element matrix (SteamVR absolute -> controller grip).
  matrix: Float32Array;
  triggerPressed: boolean;
};

function makeSlot(): ControllerSnapshotSlot {
  return {
    valid: false,
    matrix: new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]),
    triggerPressed: false,
  };
}

const controllerSnapshot: Record<ShadowControllerHand, ControllerSnapshotSlot> = {
  left: makeSlot(),
  right: makeSlot(),
};

function writeMatrixFromRows(
  out: Float32Array,
  rows: [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
  ],
) {
  out[0] = rows[0][0];  out[1] = rows[1][0];  out[2] = rows[2][0];  out[3] = 0;
  out[4] = rows[0][1];  out[5] = rows[1][1];  out[6] = rows[2][1];  out[7] = 0;
  out[8] = rows[0][2];  out[9] = rows[1][2];  out[10] = rows[2][2]; out[11] = 0;
  out[12] = rows[0][3]; out[13] = rows[1][3]; out[14] = rows[2][3]; out[15] = 1;
}

export function setShadowControllerPose(
  hand: ShadowControllerHand,
  rows:
    | [
      [number, number, number, number],
      [number, number, number, number],
      [number, number, number, number],
    ]
    | null,
  triggerPressed: boolean,
) {
  const slot = controllerSnapshot[hand];
  if (rows) {
    writeMatrixFromRows(slot.matrix, rows);
    slot.valid = true;
  } else {
    slot.valid = false;
  }
  slot.triggerPressed = triggerPressed;
}

export function getShadowControllerSnapshot(): Readonly<
  Record<ShadowControllerHand, Readonly<ControllerSnapshotSlot>>
> {
  return controllerSnapshot;
}

export function getWebXRShadowSceneSnapshot(): WebXRShadowSceneSnapshot {
  return {
    background: [...shadowSceneState.background] as [number, number, number, number],
    floorColor: [...shadowSceneState.floorColor] as [number, number, number, number],
    gridColor: [...shadowSceneState.gridColor] as [number, number, number, number],
    meshes: shadowSceneState.meshes.map(cloneMesh),
  };
}
