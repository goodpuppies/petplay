import React, { createContext, useContext, useEffect, useMemo, useRef } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { extend, type ThreeToJSXElements, useFrame } from "@react-three/fiber/webgpu";
import {
  CombinedPointer,
  useGrabPointer,
  usePointerXRInputSourceEvents,
  useRayPointer,
  useTouchPointer,
  useXRInputSourceStateContext,
  useXRSpace,
  XRSpace,
} from "@react-three/xr";
import type { Pointer } from "@pmndrs/pointer-events";
import {
  getLatestHandRawMatrix,
  WEBXR_HAND_JOINT_COUNT,
  WEBXR_HAND_JOINT_PARENTS,
} from "../openVrHandSkeleton.ts";
import {
  type HandGestureSnapshot,
  JOINT,
  XRHandGestureTracker,
} from "../xrHandGestures.ts";
import { useSetting } from "../settings.ts";
import { registerPointerHand } from "./haptics.ts";
import { registerSurfacePointer } from "./pointerSurfaces.ts";
import { HandGrabProximity } from "./handGrabProximity.ts";
import { DeferredHandPoke } from "./deferredHandPoke.ts";
import { PETPLAY_RENDER_PROPS_KEY } from "../renderProps.ts";
import { controllerGripOffset } from "./controllerGripOffset.ts";
import { gameInputBlocking } from "./gameInputBlocking.ts";
import { registerGrabPointerHand } from "./oneHandScale.ts";
import { getHeadObject } from "./trackedOrigins.ts";
import {
  controllerWristTransform,
  useExternalWristMenuActive,
  WristMenuPanel,
} from "./wristMenu/logic.tsx";
import { useDesktopDriven, WristMenuHeadHud } from "./wristMenu/desktopHud.tsx";

const handGestureTrackerContext = createContext<XRHandGestureTracker | null>(null);
const latestGestureTrackers: {
  left: XRHandGestureTracker | null;
  right: XRHandGestureTracker | null;
} = { left: null, right: null };

const latestPokeGates = new Map<string, DeferredHandPoke>();
export function getLatestHandPokeDiagnostics(hand: "left" | "right") {
  return latestPokeGates.get(hand)?.diagnostics ?? null;
}

/** Read the latest temporal gesture snapshot for a hand (for diagnostics / consumers). */
export function getLatestHandGestureSnapshot(
  hand: "left" | "right",
): HandGestureSnapshot | null {
  return latestGestureTrackers[hand]?.snapshot ?? null;
}

// deno-lint-ignore no-explicit-any
extend(THREE as any);

declare module "@react-three/fiber/webgpu" {
  // deno-lint-ignore no-empty-interface
  interface ThreeElements extends ThreeToJSXElements<typeof THREE> {}
}

const JOINT_COLORS: readonly number[] = [
  0xffffff, // 0: wrist
  0xffb703, 0xffb703, 0xffb703, 0xffd166, // 1..4: thumb
  0x38bdf8, 0x38bdf8, 0x38bdf8, 0x38bdf8, 0x00f5d4, // 5..9: index
  0x818cf8, 0x818cf8, 0x818cf8, 0x818cf8, 0xa5b4fc, // 10..14: middle
  0x818cf8, 0x818cf8, 0x818cf8, 0x818cf8, 0xa5b4fc, // 15..19: ring
  0x818cf8, 0x818cf8, 0x818cf8, 0x818cf8, 0xa5b4fc, // 20..24: pinky
];

const BONE_SEGMENT_PAIRS: readonly [number, number][] = (() => {
  const pairs: [number, number][] = [];
  for (let i = 1; i < WEBXR_HAND_JOINT_COUNT; i++) {
    const parent = WEBXR_HAND_JOINT_PARENTS[i]!;
    if (parent >= 0) pairs.push([parent, i]);
  }
  return pairs;
})();

const HAND_RAY_SIZE = 0.002;
const HAND_RAY_COLOR = 0x5ec8ff;
const HAND_RAY_RENDER_ORDER = 9999;

const HAND_POKER_HOVER_RADIUS = 0.035;
const HAND_POKER_DOWN_RADIUS = 0.012;

const NO_POINTER_EVENTS = { pointerEvents: "none" } as Record<string, unknown>;
const HAND_HUD_OVER_UI = { raythreeHudOverUi: true };
const HAND_RAY_USER_DATA = {
  raythreeHudOverUi: true,
  [PETPLAY_RENDER_PROPS_KEY]: { overlayRole: "pointer" },
};

const tmpPosA = new THREE.Vector3();
const tmpPosB = new THREE.Vector3();
const tmpMid = new THREE.Vector3();
const tmpDir = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpUp = new THREE.Vector3(0, 1, 0);
const tmpRawMat = new THREE.Matrix4();
const tmpRawInv = new THREE.Matrix4();
const tmpParentInv = new THREE.Matrix4();
const tmpJointPos = new Float32Array(WEBXR_HAND_JOINT_COUNT * 3);
const tmpHeadPos: [number, number, number] = [0, 0, 0];
const SNAP_GRAB_COLOR = 0xf472b6;
const INDEX_PINCH_COLOR = 0x4ade80;

/**
 * Rigid-mesh joint + bone debug visual for a WebXR `XRHand`.
 *
 * Anchored to `${handedness}-ray` (matching `overlay_renderer`'s live predicted raw hand pose)
 * so the decoupled renderer re-poses the whole hand from fresh OpenVR poses right before GPU draw,
 * eliminating the 1-2 frame webxr -> IPC -> renderer latency on hand movement.
 */
export const HandSkeletonDebugVisual = React.memo(function HandSkeletonDebugVisual() {
  const state = useXRInputSourceStateContext("hand");
  const tracker = useContext(handGestureTrackerContext);
  const handedness = state.inputSource.handedness;
  const referenceSpace = useXRSpace("local-floor") ?? useXRSpace();
  const anchorRef = useRef<THREE.Group | null>(null);
  const jointMeshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const boneMeshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const proximitySampler = useMemo(() => new HandGrabProximity(), []);
  const grabWorldPoint = useMemo(() => new THREE.Vector3(), []);
  const poseBuffer = useMemo(() => new Float32Array(WEBXR_HAND_JOINT_COUNT * 16), []);
  const radiiBuffer = useMemo(() => new Float32Array(WEBXR_HAND_JOINT_COUNT), []);
  const anchorUserData = useMemo(
    () => ({
      handSkeletonDebug: true,
      [PETPLAY_RENDER_PROPS_KEY]: {
        overlayRole: "stereo", overlayKey: `hand.${handedness}`, dynamicOverlay: true, sortOrder: 2,
        hiddenInPictures: true,
      },
      renderTrackingAnchor: handedness === "left" || handedness === "right"
        ? `${handedness}-ray`
        : undefined,
    }),
    [handedness],
  );

  const sphereGeo = useMemo(() => new THREE.SphereGeometry(1, 10, 8), []);
  const boneGeo = useMemo(() => new THREE.CylinderGeometry(0.004, 0.004, 1, 6), []);
  const jointMaterials = useMemo(
    () =>
      JOINT_COLORS.map((color) =>
        new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: 0.85,
          toneMapped: false,
          depthTest: true,
          depthWrite: true,
        })
      ),
    [],
  );
  const boneMaterial = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: 0x94a3b8,
        transparent: true,
        opacity: 0.65,
        toneMapped: false,
        depthTest: true,
        depthWrite: true,
      }),
    [],
  );

  useEffect(() => {
    return () => {
      sphereGeo.dispose();
      boneGeo.dispose();
      boneMaterial.dispose();
      for (const m of jointMaterials) m.dispose();
    };
  }, [sphereGeo, boneGeo, boneMaterial, jointMaterials]);

  useFrame((rootState, _delta, frame?: XRFrame | null) => {
    const refSpace = referenceSpace;
    const hand = state.inputSource.hand;
    const anchor = anchorRef.current;
    if (!frame || !refSpace || !hand || !anchor) return;

    const valid = frame.fillPoses(hand.values(), refSpace, poseBuffer);
    if (!valid) {
      for (let i = 0; i < WEBXR_HAND_JOINT_COUNT; i++) {
        const m = jointMeshRefs.current[i];
        if (m) m.visible = false;
      }
      for (let i = 0; i < BONE_SEGMENT_PAIRS.length; i++) {
        const b = boneMeshRefs.current[i];
        if (b) b.visible = false;
      }
      return;
    }

    (frame as XRFrame & {
      fillJointRadii?: (spaces: Iterable<XRJointSpace>, radii: Float32Array) => boolean;
    }).fillJointRadii?.(hand.values(), radiiBuffer);

    if (tracker) {
      const head = rootState?.gl && rootState?.camera
        ? getHeadObject(rootState.gl, rootState.camera)
        : null;
      let headPos: [number, number, number] | null = null;
      if (head) {
        tmpHeadPos[0] = head.matrixWorld.elements[12]!;
        tmpHeadPos[1] = head.matrixWorld.elements[13]!;
        tmpHeadPos[2] = head.matrixWorld.elements[14]!;
        headPos = tmpHeadPos;
      }
      const peerTracker = handedness === "left"
        ? latestGestureTrackers.right
        : handedness === "right"
        ? latestGestureTrackers.left
        : null;
      // Match HandGrabPointer's joint; PetPlay local-floor poses and scene use the same coordinates.
      grabWorldPoint.fromArray(poseBuffer, JOINT.MIDDLE_METACARPAL * 16 + 12);
      const targetProximity = proximitySampler.sample(rootState.scene, grabWorldPoint);
      const snap = tracker.update(
        poseBuffer, performance.now(), headPos, peerTracker, targetProximity,
      );
      // Live visual feedback: magenta on middle/ring/pinky during snapGrab, lime on tips during pinch.
      const grabActive = snap.snapGrab.active;
      const pinchActive = snap.indexPinch.active;
      jointMaterials[4]!.color.setHex(pinchActive ? INDEX_PINCH_COLOR : JOINT_COLORS[4]!);
      jointMaterials[9]!.color.setHex(pinchActive ? INDEX_PINCH_COLOR : JOINT_COLORS[9]!);
      for (let i = 10; i < WEBXR_HAND_JOINT_COUNT; i++) {
        jointMaterials[i]!.color.setHex(grabActive ? SNAP_GRAB_COLOR : JOINT_COLORS[i]!);
      }
    }

    const rawMatArr = handedness === "left" || handedness === "right"
      ? getLatestHandRawMatrix(handedness)
      : null;
    const parent = anchor.parent;
    let useRawAnchor = false;
    if (rawMatArr && parent) {
      parent.updateMatrixWorld(false);
      tmpRawMat.fromArray(rawMatArr);
      tmpParentInv.copy(parent.matrixWorld).invert();
      anchor.matrix.copy(tmpParentInv).multiply(tmpRawMat);
      anchor.matrixWorldNeedsUpdate = true;
      tmpRawInv.copy(tmpRawMat).invert();
      useRawAnchor = true;
    } else {
      anchor.matrix.identity();
      anchor.matrixWorldNeedsUpdate = true;
    }

    for (let i = 0; i < WEBXR_HAND_JOINT_COUNT; i++) {
      const base = i * 16;
      tmpPosA.set(poseBuffer[base + 12]!, poseBuffer[base + 13]!, poseBuffer[base + 14]!);
      if (useRawAnchor) tmpPosA.applyMatrix4(tmpRawInv);
      tmpJointPos[i * 3 + 0] = tmpPosA.x;
      tmpJointPos[i * 3 + 1] = tmpPosA.y;
      tmpJointPos[i * 3 + 2] = tmpPosA.z;

      const mesh = jointMeshRefs.current[i];
      if (!mesh) continue;
      const r = Number.isFinite(radiiBuffer[i]) && radiiBuffer[i]! > 0
        ? radiiBuffer[i]! * 0.65
        : 0.007;
      mesh.visible = true;
      mesh.position.copy(tmpPosA);
      mesh.scale.set(r, r, r);
      mesh.updateMatrix();
    }

    for (let i = 0; i < BONE_SEGMENT_PAIRS.length; i++) {
      const boneMesh = boneMeshRefs.current[i];
      if (!boneMesh) continue;
      const [aIdx, bIdx] = BONE_SEGMENT_PAIRS[i]!;
      tmpPosA.set(tmpJointPos[aIdx * 3]!, tmpJointPos[aIdx * 3 + 1]!, tmpJointPos[aIdx * 3 + 2]!);
      tmpPosB.set(tmpJointPos[bIdx * 3]!, tmpJointPos[bIdx * 3 + 1]!, tmpJointPos[bIdx * 3 + 2]!);
      tmpDir.subVectors(tmpPosB, tmpPosA);
      const len = tmpDir.length();
      if (len < 1e-4 || len > 0.3) {
        boneMesh.visible = false;
        continue;
      }
      tmpMid.addVectors(tmpPosA, tmpPosB).multiplyScalar(0.5);
      tmpDir.multiplyScalar(1 / len);
      tmpQuat.setFromUnitVectors(tmpUp, tmpDir);
      boneMesh.visible = true;
      boneMesh.position.copy(tmpMid);
      boneMesh.quaternion.copy(tmpQuat);
      boneMesh.scale.set(1, len, 1);
      boneMesh.updateMatrix();
    }
  });

  return (
    <group ref={anchorRef as never} matrixAutoUpdate={false} userData={anchorUserData}>
      {JOINT_COLORS.map((_, i) => (
        <mesh
          key={`j-${i}`}
          ref={(el: THREE.Mesh | null) => {
            if (el && jointMeshRefs.current[i] !== el) el.visible = false;
            jointMeshRefs.current[i] = el;
          }}
          geometry={sphereGeo as never}
          material={jointMaterials[i] as never}
          matrixAutoUpdate={false}
          renderOrder={5000}
          userData={HAND_HUD_OVER_UI}
          {...NO_POINTER_EVENTS}
        />
      ))}
      {BONE_SEGMENT_PAIRS.map((_, i) => (
        <mesh
          key={`b-${i}`}
          ref={(el: THREE.Mesh | null) => {
            if (el && boneMeshRefs.current[i] !== el) el.visible = false;
            boneMeshRefs.current[i] = el;
          }}
          geometry={boneGeo as never}
          material={boneMaterial as never}
          matrixAutoUpdate={false}
          renderOrder={4999}
          userData={HAND_HUD_OVER_UI}
          {...NO_POINTER_EVENTS}
        />
      ))}
    </group>
  );
});

function HandRayBeam({ pointer }: { pointer: Pointer }) {
  const ref = useRef<THREE.Mesh | null>(null);
  const material = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: HAND_RAY_COLOR,
        transparent: true,
        opacity: 0.85,
        toneMapped: false,
        depthTest: true,
        depthWrite: false,
      }),
    [],
  );
  useEffect(() => () => material.dispose(), [material]);

  useFrame(() => {
    const mesh = ref.current;
    if (!mesh) return;
    if (!pointer.getEnabled()) {
      mesh.visible = false;
      return;
    }
    const intersection = pointer.getIntersection();
    const length = intersection?.distance;
    if (
      intersection == null || intersection.object?.isVoidObject === true ||
      length == null || !Number.isFinite(length) || length <= 0
    ) {
      mesh.visible = false;
      return;
    }
    mesh.visible = true;
    mesh.position.set(0, 0, -length / 2);
    mesh.scale.set(HAND_RAY_SIZE, HAND_RAY_SIZE, length);
    mesh.updateMatrix();
  });

  return (
    <mesh
      ref={(mesh: THREE.Mesh | null) => {
        if (mesh && ref.current !== mesh) mesh.visible = false;
        ref.current = mesh;
      }}
      matrixAutoUpdate={false}
      renderOrder={HAND_RAY_RENDER_ORDER}
      material={material as never}
      userData={HAND_RAY_USER_DATA}
      {...NO_POINTER_EVENTS}
    >
      <boxGeometry args={[1, 1, 1]} />
    </mesh>
  );
}

function HandRayPointer() {
  const state = useXRInputSourceStateContext("hand");
  const ref = useRef<THREE.Object3D | null>(null);
  const pointer = useRayPointer(ref as never, state, { minDistance: 0.15, makeDefault: true });
  usePointerXRInputSourceEvents(pointer, state.inputSource, "select", state.events);
  const handedness = state.inputSource.handedness;

  useEffect(() => {
    if (handedness !== "left" && handedness !== "right") return;
    registerSurfacePointer(pointer, handedness);
    const unregisterHaptics = registerPointerHand(pointer.id, handedness);
    const unregisterBlocking = gameInputBlocking.register(pointer, handedness);
    return () => {
      unregisterHaptics();
      unregisterBlocking();
    };
  }, [pointer, handedness]);

  return (
    <XRSpace ref={ref as never} space="target-ray-space">
      <group userData={{ renderTrackingAnchor: `${handedness}-ray` }}>
        <HandRayBeam pointer={pointer} />
      </group>
    </XRSpace>
  );
}

const handGripOffsets = {
  left: controllerGripOffset("left"),
  right: controllerGripOffset("right"),
};

/**
 * Registers a hand grab pointer the way controllers register theirs, so a one-hand carry is
 * re-posed by the renderer from fresh device poses (`withOneHandScale`'s render follow) instead of
 * trailing the optical joints at the worker's rate. The carry is latched against the render
 * anchor's own frame: for a hand, `${hand}-ray` is the raw device pose and `${hand}-hand` that
 * pose times the controller grip offset (as {@link HandDeviceGripMount}).
 */
function registerHandGrabPointer(
  pointer: Pointer,
  hand: "left" | "right",
  inputSource: XRInputSource,
  space: "hand" | "ray",
): () => void {
  const unregisterGrab = registerGrabPointerHand(pointer, hand, inputSource, space, (target) => {
    const raw = getLatestHandRawMatrix(hand);
    if (!raw) return false;
    target.fromArray(raw);
    if (space === "hand") target.multiply(handGripOffsets[hand]);
    return true;
  });
  const unregisterBlocking = gameInputBlocking.register(pointer, hand);
  return () => {
    unregisterGrab();
    unregisterBlocking();
  };
}

/** Drives a grab pointer from the temporal `snapGrab` gesture (middle + ring + pinky snapping closed). */
function useSnapGrabPointerEvents(pointer: Pointer): void {
  const tracker = useContext(handGestureTrackerContext);
  const wasDownRef = useRef(false);

  useEffect(() => {
    return () => {
      if (wasDownRef.current) {
        wasDownRef.current = false;
        pointer.up({ timeStamp: performance.now(), button: 0 });
      }
    };
  }, [pointer]);

  useFrame(() => {
    const active = Boolean(tracker?.snapshot.valid && tracker.snapshot.snapGrab.active);
    if (active === wasDownRef.current) return;
    wasDownRef.current = active;
    const now = performance.now();
    if (active) {
      pointer.down({ timeStamp: now, button: 0 });
    } else {
      pointer.up({ timeStamp: now, button: 0 });
    }
  });
}

function HandGrabPointer() {
  const state = useXRInputSourceStateContext("hand");
  const ref = useRef<THREE.Object3D | null>(null);
  const pointer = useGrabPointer(ref as never, state, { radius: 0.09 });
  useSnapGrabPointerEvents(pointer);
  const inputSource = state.inputSource;

  useEffect(() => {
    const handedness = inputSource.handedness;
    if (handedness !== "left" && handedness !== "right") return;
    return registerHandGrabPointer(pointer, handedness, inputSource, "hand");
  }, [pointer, inputSource]);

  return <XRSpace ref={ref as never} space="middle-finger-metacarpal" />;
}

function HandGrabRayPointer() {
  const state = useXRInputSourceStateContext("hand");
  const ref = useRef<THREE.Object3D | null>(null);
  const pointer = useRayPointer(
    ref as never,
    state,
    { minDistance: 0.08, makeDefault: true },
    "grab",
  );
  useSnapGrabPointerEvents(pointer);
  const inputSource = state.inputSource;

  useEffect(() => {
    const handedness = inputSource.handedness;
    if (handedness !== "left" && handedness !== "right") return;
    registerSurfacePointer(pointer, handedness);
    return registerHandGrabPointer(pointer, handedness, inputSource, "ray");
  }, [pointer, inputSource]);

  return <XRSpace ref={ref as never} space="target-ray-space" />;
}

function HandIndexTouchPointer() {
  const tracker = useContext(handGestureTrackerContext);
  const state = useXRInputSourceStateContext("hand");
  const ref = useRef<THREE.Object3D | null>(null);
  const gateRef = useRef<DeferredHandPoke | null>(null);
  const tip = useMemo(() => new THREE.Vector3(), []);
  const pointer = useTouchPointer(
    ref as never,
    state,
    {
      hoverRadius: HAND_POKER_HOVER_RADIUS,
      downRadius: HAND_POKER_DOWN_RADIUS,
      button: 0,
      clickThresholdMs: 450,
    },
    "poker",
  );

  useEffect(() => {
    const originalDown = pointer.down;
    const originalUp = pointer.up;
    const gate = new DeferredHandPoke(pointer, originalDown.bind(pointer), originalUp.bind(pointer));
    gateRef.current = gate;
    const side = state.inputSource.handedness;
    latestPokeGates.set(side, gate);
    pointer.down = ((event) => {
      const snapshot = tracker?.snapshot;
      gate.enter(event.timeStamp ?? performance.now(), snapshot?.pokeConfidence ?? 0, Boolean(snapshot?.valid));
    }) as typeof pointer.down;
    pointer.up = (() => { /* Completion requires outward motion beyond the release radius. */ }) as typeof pointer.up;
    return () => {
      gate.reset();
      if (latestPokeGates.get(side) === gate) latestPokeGates.delete(side);
      gateRef.current = null;
      pointer.down = originalDown;
      pointer.up = originalUp;
    };
  }, [pointer, tracker, state.inputSource]);

  useFrame((rootState) => {
    const space = ref.current;
    const snapshot = tracker?.snapshot;
    space?.updateWorldMatrix(true, false);
    if (space) tip.setFromMatrixPosition(space.matrixWorld);
    gateRef.current?.update(
      performance.now(), snapshot?.pokeConfidence ?? 0,
      Boolean(snapshot?.valid && space && space.transformReady !== false), tip, rootState.scene,
    );
  });

  return <XRSpace ref={ref as never} space="index-finger-tip" />;
}

export function PetplayDefaultXRHand() {
  const state = useXRInputSourceStateContext("hand");
  const handedness = state.inputSource.handedness;
  const side = handedness === "left" ? "left" : "right";
  const tracker = useMemo(() => new XRHandGestureTracker(side), [side]);

  useEffect(() => {
    latestGestureTrackers[side] = tracker;
    return () => {
      tracker.reset();
      if (latestGestureTrackers[side] === tracker) latestGestureTrackers[side] = null;
    };
  }, [side, tracker]);

  return (
    <handGestureTrackerContext.Provider value={tracker}>
      <HandSkeletonDebugVisual />
      <CombinedPointer>
        <HandGrabPointer />
        <HandGrabRayPointer />
      </CombinedPointer>
      <CombinedPointer>
        <HandIndexTouchPointer />
        <HandRayPointer />
      </CombinedPointer>
    </handGestureTrackerContext.Provider>
  );
}

/**
 * The controllers' grip mount, for a tracked hand: the hand device's raw pose (what the native
 * renderer uses as `${side}-ray` for hands) times IWER's controller ray-to-grip offset, tagged
 * `${side}-hand`. The scene must hold the panel in the very frame the renderer re-poses it from:
 * the `/pose/tip` target ray differs from the raw pose by a rotation, and a dragged panel's offset
 * would then move one way in the scene (where grabs hit) and another on screen.
 */
function HandDeviceGripMount({ side, children }: {
  side: "left" | "right";
  children: React.ReactNode;
}) {
  const offset = useMemo(() => controllerGripOffset(side), [side]);
  const userData = useMemo(() => ({ renderTrackingAnchor: `${side}-hand` }), [side]);
  const ref = useRef<THREE.Group | null>(null);
  useFrame(() => {
    const group = ref.current;
    const parent = group?.parent;
    if (!group || !parent) return;
    const raw = getLatestHandRawMatrix(side);
    if (raw) {
      parent.updateWorldMatrix(true, false);
      tmpRawMat.fromArray(raw).multiply(offset);
      group.matrix.copy(tmpParentInv.copy(parent.matrixWorld).invert()).multiply(tmpRawMat);
    } else {
      group.matrix.identity();
    }
    group.matrixWorldNeedsUpdate = true;
  }, -1);
  return (
    <group ref={ref} matrixAutoUpdate={false} userData={userData}>{children}</group>
  );
}

/** Either hand: the one named by `wristMenuHand` wears the wrist menu on its wrist space. */
export function NativeHandHud({ actorId }: { actorId?: string | null }) {
  const handedness = useXRInputSourceStateContext("hand").inputSource.handedness;
  const wristHand = useSetting("wristMenuHand");
  const scale = useSetting("wristMenuScale");
  const hostHandedness: "left" | "right" | undefined =
    handedness === "left" || handedness === "right" ? handedness : undefined;
  const transform = useMemo(
    () => controllerWristTransform(hostHandedness, scale),
    [hostHandedness, scale],
  );
  const desktopDriven = useDesktopDriven(wristHand);
  const delegated = useExternalWristMenuActive();

  if (handedness !== wristHand) {
    return <PetplayDefaultXRHand />;
  }
  if (desktopDriven) {
    return (
      <>
        <PetplayDefaultXRHand />
        <WristMenuHeadHud actorId={actorId} />
      </>
    );
  }
  if (delegated) {
    return <PetplayDefaultXRHand />;
  }
  return (
    <>
      <PetplayDefaultXRHand />
      <HandDeviceGripMount side={hostHandedness!}>
        <WristMenuPanel
          hostHandedness={hostHandedness}
          transform={transform}
          attachedToController
          actorId={actorId}
        />
      </HandDeviceGripMount>
    </>
  );
}
