import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { extend, type ThreeToJSXElements, useFrame, useThree } from "@react-three/fiber/webgpu";
import { defaultApply, type HandleState, type HandleStore } from "@pmndrs/handle";
import { PetPlayHandle, type PetPlayHandleOptions } from "./petplayHandleStore.tsx";
import { Container } from "../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { Icon, type IconName } from "./ui/icons.tsx";
import { Text } from "./ui/text.tsx";
import { COLOR } from "./ui/tokens.ts";
import {
  grabPointerHand,
  isPointerOneHandScaling,
  ONE_HAND_SCALE_MAX_WIDTH,
  readGrabPointerStickY,
  relatchCarryOffset,
  setCarryPushVelocity,
  shiftCarryOffsetAlongRay,
  withOneHandScale,
} from "./oneHandScale.ts";
import { pushPullGrab } from "./pushPull.ts";
import type {
  PointerEvent as PenPointerEvent,
  WheelEvent as PenWheelEvent,
} from "@pmndrs/pointer-events";
import { useGrabboxOutlineVisible } from "./grabboxOutlineMode.ts";
import { penHandler } from "./penEvents.ts";
import { PetplayElement } from "./petplayElement.tsx";
import { MARK_SORT_ORDER, type PetplayRenderProps } from "../renderProps.ts";
import { DEFAULT_SHAKE, ShakeDetector } from "./shakeToFace.ts";
import {
  dropFaceTurn,
  dropStaleFaceTurn,
  finishReleasedTurns,
  finishTurnOnRelease,
  type HeadPose,
  isFaceTurning,
  startFaceTurn,
  stepFaceTurn,
  stepReleasedTurns,
} from "./faceTurn.ts";
import {
  distanceAlongView,
  FILL_DURATION_MS,
  FILL_SNAP_RATIO,
  fillPlacement,
  fillPose,
  isAtPose,
  moveToward,
} from "./fillView.ts";
import { getHeadsetLens } from "../headsetLens.ts";
import { isDesktopDrivenModel } from "./desktopDriven.ts";
import { getControllerModel } from "./laserOffset.ts";
import { getHeadObject } from "./trackedOrigins.ts";
import { pulseForPointerEvent } from "./haptics.ts";
import { registerHandGrabTarget } from "./handGrabProximity.ts";
import "./pointerSurfaces.ts";

// deno-lint-ignore no-explicit-any
extend(THREE as any);

declare module "@react-three/fiber/webgpu" {
  // deno-lint-ignore no-empty-interface
  interface ThreeElements extends ThreeToJSXElements<typeof THREE> {}
}

/** Default frame tint (shared with the display wireframe in prior code paths). */
export const DEFAULT_GRABBOX_LINE_COLOR = 0x7ec8e3;
/** Default thumbstick push/pull speed along the grabbing ray (metres per second). */
export const JOYSTICK_PUSH_PULL_METERS_PER_SECOND = 2;
/** World max-extent below which shrinking a GrabBox arms dismiss (delete/close on release). */
export const DISMISS_ARM_SIZE_METERS = 0.1;
/** Hysteresis threshold above which an armed GrabBox disarms again. */
export const DISMISS_DISARM_SIZE_METERS = 0.13;

export function nextDismissArmed(currentlyArmed: boolean, worldSizeMeters: number): boolean {
  return currentlyArmed
    ? worldSizeMeters < DISMISS_DISARM_SIZE_METERS
    : worldSizeMeters < DISMISS_ARM_SIZE_METERS;
}

/** What to scale a box by whose longest edge is `size` metres: one that was larger already may stay. */
export function sizeLimitFactor(size: number, sizeAtGrab: number): number {
  return Math.min(1, Math.max(ONE_HAND_SCALE_MAX_WIDTH, sizeAtGrab) / size);
}

/**
 * The one-hand trigger resize ({@link withOneHandScale}): while one hand grabs the box, pulling
 * its trigger resizes the target. Leave it off where a grab must not resize (a locked node).
 */
export type TriggerResize = {
  /** Let the renderer carry the target with the grabbing controller (free grabs, not hinges). */
  carryWithController?: boolean;
  /** Apply the global laser-grab smoothing setting. Defaults to true. */
  smoothLaserGrab?: boolean;
};

/** Handle options, plus the trigger resize, which travels with them through wrapping layers. */
export type GrabBoxManipulationOptions = Omit<PetPlayHandleOptions<unknown>, "filter"> & {
  triggerResize?: TriggerResize;
};

export type GrabBoxProps = {
  width: number;
  height: number;
  depth: number;
  /** Albedo / emissive tint. */
  lineColor?: number;
  /** `edges` draws only the 12 box edges; `mesh` keeps the old triangle wireframe with face diagonals. */
  wireframeMode?: "edges" | "mesh";
  /**
   * When `false`, XR **trigger rays** ignore this hull so they can hit children behind the shell
   * (keyboard keys). Squeeze “grab” still collides. Default `true` for generic shells like the display bezel.
   */
  shellRayPickable?: boolean;
  /** Include the invisible interaction hull. Use `false` for purely visual/edit hints. */
  interactionHull?: boolean;
  interactionHullFilter?: (
    pointerId: number,
    pointerType: string,
    pointerState: unknown,
  ) => boolean;
  /** Draw the wireframe chrome. The invisible interaction hull remains active. */
  visibleChrome?: boolean;
  /**
   * Whether this spatial-object boundary owns manipulation for its complete subtree.
   * Defaults to true; decorative/action-only boxes must explicitly opt out.
   */
  grabbable?: boolean;
  /** Whether thumbstick up/down pushes/pulls this box along the grabbing ray. Defaults to true. */
  joystickPushPull?: boolean;
  manipulationTargetRef?: React.RefObject<THREE.Object3D | null>;
  manipulationOptions?: GrabBoxManipulationOptions;
  manipulationStoreRef?: React.Ref<HandleStore<unknown>>;
  grabFilter?: (event: PenPointerEvent) => boolean;
  /** Select/focus this spatial object without coupling its contents to a specific node type. */
  onSpatialFocus?: () => void;
  /** Report hover at the spatial-object boundary without coupling chrome to its contents. */
  onSpatialHoverChange?: (hovered: boolean) => void;
  /**
   * Universal close / trash / delete callback for this spatial element. When provided, shrinking
   * the box below `DISMISS_ARM_SIZE_METERS` (via two-hand pinch OR one-hand trigger resize) arms
   * the red dismiss indicator and invokes `onDismiss` on release.
   */
  onDismiss?: () => void;
  userData?: Record<string, unknown>;
  /** Uikit + this box both use a centered origin; children only need a `contentOffset` nudge, not a pivot correction. */
  children?: React.ReactNode;
};

/**
 * Ends a grab whose pointer no longer holds capture of the handle.
 *
 * A pointer can drop its capture without emitting `pointerup` or
 * `pointercancel`: when it is disabled (`CombinedPointer` swapping the grip
 * sphere and the grab ray, a controller losing its input source), when it
 * exits, or when the squeeze is released while it is disabled. The
 * `HandleStore` never hears about it and keeps the pointer as grabbing, and
 * because it only checks its own bookkeeping, every later hover of that
 * pointer over the handle moves the object again.
 *
 * @returns whether a stale grab was cancelled
 */
export function cancelStaleHandleGrab(store: HandleStore<unknown>): boolean {
  for (const [pointerId, object] of store.capturedObjects) {
    if (!object.hasPointerCapture(pointerId)) {
      store.cancel();
      return true;
    }
  }
  return false;
}

/**
 * Bar cross-section in meters. The headset sees these bars at full eye
 * resolution, where 2 mm already reads as a clear line; the desktop preview
 * only has 1080p over the same FOV, so it is worth capturing larger to inspect
 * them.
 */
export const GRABBOX_CHROME_THICKNESS = 0.002;

/**
 * The box outline as twelve thin bars.
 *
 * This used to be a `lineSegments` with a raythree `bridge`, which the lowerer
 * turns into merged tube geometry: the overlay extracts and uploads it, issues
 * the draw, and nothing appears — grab boxes had no chrome in the headset or in
 * captures. Meshes draw on both the raylib and WebGPU paths, so the outline is
 * built from boxes instead of lines. `raythreeHudOverUi` keeps it above the
 * uikit pass that draws the keys and panels over everything before it.
 */
/**
 * Build one merged `BufferGeometry` containing all 12 wireframe edge bars of a box centered at
 * `(0, 0, 0)`. One mesh + one draw call, with exact `boundingBox` / `boundingSphere` matching the
 * grab box itself.
 */
function buildGrabBoxFrameGeometry(
  width: number,
  height: number,
  depth: number,
  t: number,
): THREE.BufferGeometry {
  const hx = width / 2;
  const hy = height / 2;
  const hz = depth / 2;
  const bars: Array<{ position: [number, number, number]; size: [number, number, number] }> = [];
  for (const y of [-hy, hy]) {
    for (const z of [-hz, hz]) {
      bars.push({ position: [0, y, z], size: [width + t, t, t] });
    }
  }
  for (const x of [-hx, hx]) {
    for (const z of [-hz, hz]) {
      bars.push({ position: [x, 0, z], size: [t, height + t, t] });
    }
  }
  for (const x of [-hx, hx]) {
    for (const y of [-hy, hy]) {
      bars.push({ position: [x, y, 0], size: [t, t, depth + t] });
    }
  }

  const vertsPerBar = 24;
  const indicesPerBar = 36;
  const positions = new Float32Array(bars.length * vertsPerBar * 3);
  const normals = new Float32Array(bars.length * vertsPerBar * 3);
  const uvs = new Float32Array(bars.length * vertsPerBar * 2);
  const indices = new Uint16Array(bars.length * indicesPerBar);

  for (let b = 0; b < bars.length; b++) {
    const bar = bars[b]!;
    const box = new THREE.BoxGeometry(bar.size[0], bar.size[1], bar.size[2]);
    const posAttr = box.getAttribute("position") as THREE.BufferAttribute;
    const normAttr = box.getAttribute("normal") as THREE.BufferAttribute;
    const uvAttr = box.getAttribute("uv") as THREE.BufferAttribute;
    const idxAttr = box.getIndex()!;
    const vOff = b * vertsPerBar;
    const iOff = b * indicesPerBar;
    for (let i = 0; i < vertsPerBar; i++) {
      positions[(vOff + i) * 3] = posAttr.getX(i) + bar.position[0];
      positions[(vOff + i) * 3 + 1] = posAttr.getY(i) + bar.position[1];
      positions[(vOff + i) * 3 + 2] = posAttr.getZ(i) + bar.position[2];
      normals[(vOff + i) * 3] = normAttr.getX(i);
      normals[(vOff + i) * 3 + 1] = normAttr.getY(i);
      normals[(vOff + i) * 3 + 2] = normAttr.getZ(i);
      uvs[(vOff + i) * 2] = uvAttr.getX(i);
      uvs[(vOff + i) * 2 + 1] = uvAttr.getY(i);
    }
    for (let i = 0; i < indicesPerBar; i++) {
      indices[iOff + i] = idxAttr.getX(i) + vOff;
    }
    box.dispose();
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function GrabBoxFrame(
  { width, height, depth, color }: {
    width: number;
    height: number;
    depth: number;
    color: THREE.Color;
  },
) {
  const t = GRABBOX_CHROME_THICKNESS;
  const geometry = useMemo(
    () => buildGrabBoxFrameGeometry(width, height, depth, t),
    [width, height, depth, t],
  );
  useEffect(() => () => geometry.dispose(), [geometry]);
  const renderProps = useMemo(
    () => ({ overlayRole: "stereo" as const, hudOverUi: true }),
    [],
  );
  return (
    <PetplayElement renderProps={renderProps}>
      <mesh
        geometry={geometry}
        {...({ pointerEvents: "none" } as Record<string, unknown>)}
      >
        <meshBasicMaterial color={color} toneMapped={false} />
      </mesh>
    </PetplayElement>
  );
}

const NO_POINTER_EVENTS = () => false;
const _dismissHeadPos = new THREE.Vector3();
const _dismissSelfPos = new THREE.Vector3();
const _dismissParentScale = new THREE.Vector3();
const _dismissParentQuat = new THREE.Quaternion();
const _dismissWorldQuat = new THREE.Quaternion();
const _dismissLookMat = new THREE.Matrix4();
const _dismissUp = new THREE.Vector3(0, 1, 0);

/** How far from its middle a box of this size can reach, whichever way it is turned, and a little. */
export function clearanceOf(size: readonly [number, number, number]): number {
  return Math.hypot(...size) / 2 + 0.01;
}

/**
 * Content that always billboards toward the user's head and counter-scales its parent so it stays
 * a crisp constant world size, readable from any side of the element it sits on.
 */
export function ViewerFacing(
  { children, lift = 0, clearOf, tag }: {
    children: React.ReactNode;
    /** Metres toward the viewer, so the element it marks can't hide it from behind. */
    lift?: number;
    /**
     * The size of what it marks, in the parent's units: moves it in front of all of that, however
     * that is turned. SteamVR stacks its overlays itself, so being nearer is what counts there.
     */
    clearOf?: readonly [width: number, height: number, depth: number];
    /** userData marker for inspection. */
    tag?: string;
  },
) {
  const groupRef = useRef<THREE.Group>(null);
  const liftRef = useRef<THREE.Group>(null);
  const camera = useThree((state) => state.camera);
  const renderer = useThree((state) => state.renderer);

  useFrame(() => {
    const node = groupRef.current;
    const parent = node?.parent;
    if (!node || !parent) return;

    const xr = (renderer as unknown as {
      xr?: { getCamera?: (cam: THREE.Camera) => THREE.Camera };
    }).xr;
    const head = Deno.args.includes("--desktop")
      ? camera
      : xr?.getCamera?.(camera as unknown as THREE.Camera) ?? camera;
    head.updateWorldMatrix(true, false);
    head.getWorldPosition(_dismissHeadPos);

    parent.updateWorldMatrix(true, false);
    parent.getWorldScale(_dismissParentScale);
    parent.getWorldQuaternion(_dismissParentQuat);
    node.getWorldPosition(_dismissSelfPos);

    // Counter-scale so it stays readable even when the element is tiny.
    node.scale.set(
      1 / Math.max(1e-4, Math.abs(_dismissParentScale.x)),
      1 / Math.max(1e-4, Math.abs(_dismissParentScale.y)),
      1 / Math.max(1e-4, Math.abs(_dismissParentScale.z)),
    );

    if (liftRef.current) {
      const { x, y, z } = _dismissParentScale;
      liftRef.current.position.z = clearOf
        ? lift + clearanceOf([clearOf[0] * x, clearOf[1] * y, clearOf[2] * z])
        : lift;
    }

    // Point local +Z toward the user's head in parent-local space.
    _dismissLookMat.lookAt(_dismissHeadPos, _dismissSelfPos, _dismissUp);
    _dismissWorldQuat.setFromRotationMatrix(_dismissLookMat);
    node.quaternion.copy(_dismissParentQuat).invert().multiply(_dismissWorldQuat);
  });

  return (
    <group ref={groupRef} userData={{ bridge: { kind: "skip" }, viewerFacing: tag ?? true }}>
      <group ref={liftRef} position={[0, 0, lift]}>{children}</group>
    </group>
  );
}

/** In front of what it marks at any angle, and when that is a solid object. */
const BADGE_RENDER_PROPS: PetplayRenderProps = { sortOrder: MARK_SORT_ORDER };

/** A round icon badge facing the viewer (see {@link ViewerFacing}), optionally with a label under it. */
export function ViewerFacingBadge(
  {
    icon,
    color,
    background,
    sizePixels = 120,
    lift = 0,
    clearOf,
    opacity = 1,
    label,
    labelColor,
  }: {
    icon: IconName;
    color: string;
    background: string;
    /** Diameter in millimetres (pixelSize 0.001). */
    sizePixels?: number;
    lift?: number;
    clearOf?: readonly [number, number, number];
    /** Of all of it, to fade it. */
    opacity?: number;
    label?: string | null;
    labelColor?: string;
  },
) {
  return (
    <ViewerFacing lift={lift} clearOf={clearOf} tag={icon}>
      <PetplayElement renderProps={BADGE_RENDER_PROPS}>
        <Container
          pixelSize={0.001}
          flexDirection="column"
          alignItems="center"
          gap={6}
          pointerEventsType={NO_POINTER_EVENTS}
        >
          <Container
            width={sizePixels}
            height={sizePixels}
            borderRadius={sizePixels / 2}
            backgroundColor={background}
            backgroundOpacity={0.32 * opacity}
            opacity={0.82 * opacity}
            alignItems="center"
            justifyContent="center"
          >
            <Icon
              name={icon}
              size={Math.round(sizePixels * 0.63)}
              color={color}
              opacity={opacity}
            />
          </Container>
          {label
            ? (
              <Container
                paddingX={10}
                paddingY={4}
                borderRadius={10}
                backgroundColor={COLOR.ground}
                backgroundOpacity={0.6 * opacity}
              >
                <Text
                  fontSize={Math.round(sizePixels * 0.3)}
                  color={labelColor ?? "#ffffff"}
                  opacity={opacity}
                >
                  {label}
                </Text>
              </Container>
            )
            : null}
        </Container>
      </PetplayElement>
    </ViewerFacing>
  );
}

/** Translucent red trash icon in front of the shrunken element (~12 cm). */
function DismissIndicator({ size }: { size: readonly [number, number, number] }) {
  return (
    <ViewerFacingBadge
      icon="delete"
      color={COLOR.dangerBright}
      background={COLOR.danger}
      clearOf={size}
    />
  );
}

/** The head, refreshed by every mounted GrabBox's frame callback (all see the same camera). */
let viewerHead: THREE.Object3D | null = null;
const shakeDetectors = new WeakMap<THREE.Object3D, ShakeDetector>();
const _shakeCenter = new THREE.Vector3();
const _headPose: HeadPose = { position: new THREE.Vector3(), quaternion: new THREE.Quaternion() };

/** Where the head is now; the result is reused by the next call. */
function viewerHeadPose(): HeadPose | null {
  if (viewerHead == null) return null;
  viewerHead.updateWorldMatrix(true, false);
  viewerHead.getWorldPosition(_headPose.position);
  viewerHead.getWorldQuaternion(_headPose.quaternion);
  return _headPose;
}

/**
 * Inside something that moves with the head or a hand (the wrist menu, its 2D corner HUD, a
 * window pinned to a controller).
 */
function trackingAnchorOf(object: THREE.Object3D): string | null {
  for (let o: THREE.Object3D | null = object; o != null; o = o.parent) {
    if (typeof o.userData.renderTrackingAnchor === "string") {
      return o.userData.renderTrackingAnchor;
    }
  }
  return null;
}

function followsTrackedSpace(object: THREE.Object3D): boolean {
  const anchor = trackingAnchorOf(object);
  return anchor != null && anchor !== "world" && anchor !== "world-origin";
}

function followsHandSpace(object: THREE.Object3D): boolean {
  const anchor = trackingAnchorOf(object);
  return anchor != null && anchor !== "head" && anchor !== "world" && anchor !== "world-origin";
}

/** Grabs that may turn freely; hinges, locked rotation and rotate-as handles keep their own. */
function canFaceViewer(options: Omit<PetPlayHandleOptions<unknown>, "filter">): boolean {
  const { translate, rotate } = options;
  return (translate == null || translate === true) && (rotate == null || rotate === true);
}

/** Windows snapping to fill the 2D view, by grab target ({@link pullFillsView}). */
const fillAnims = new WeakMap<THREE.Object3D, { startMs: number; prevU: number }>();
const _fillHead = new THREE.Vector3();
const _fillHeadQuaternion = new THREE.Quaternion();
const _fillCenter = new THREE.Vector3();
const _fillScale = new THREE.Vector3();
const _fillPosition = new THREE.Vector3();
const _fillQuaternion = new THREE.Quaternion();

/**
 * The pose at which `box` (a GrabBox of local `size`) fills the 2D view, into `_fillPosition` and
 * `_fillQuaternion`, and how far ahead it is now. Undefined without a head or a lens.
 */
function viewFill(
  box: THREE.Object3D,
  size: readonly [number, number, number],
): { distance: number; ahead: number } | undefined {
  const head = viewerHead, lens = getHeadsetLens();
  if (head == null || lens == null) return undefined;
  head.updateWorldMatrix(true, false);
  head.getWorldPosition(_fillHead);
  head.getWorldQuaternion(_fillHeadQuaternion);
  box.updateWorldMatrix(true, false);
  box.getWorldScale(_fillScale);
  const placement = fillPlacement(
    lens,
    size[0] * Math.abs(_fillScale.x),
    size[1] * Math.abs(_fillScale.y),
    size[2] * Math.abs(_fillScale.z),
  );
  fillPose(_fillHead, _fillHeadQuaternion, placement, _fillPosition, _fillQuaternion);
  const ahead = distanceAlongView(
    _fillHead,
    _fillHeadQuaternion,
    box.getWorldPosition(_fillCenter),
  );
  return { distance: placement.distance, ahead };
}

/**
 * A pull of `step` metres (negative) on a mouse-driven (2D) grab: once the window is close enough
 * to nearly fill the view, the pull snaps it to fill the view instead ({@link stepViewFill}
 * animates it) and stops there, so it can't pass through the eye. Returns true when it took the
 * pull.
 */
function pullFillsView(
  target: THREE.Object3D,
  box: THREE.Object3D,
  size: readonly [number, number, number],
  pointerId: number,
  step: number,
): boolean {
  if (step >= 0 || followsTrackedSpace(target)) return false;
  const hand = grabPointerHand(pointerId);
  if (hand == null || !isDesktopDrivenModel(getControllerModel(hand))) return false;
  const fill = viewFill(box, size);
  if (fill == null || fill.ahead <= 0 || fill.ahead + step > fill.distance * FILL_SNAP_RATIO) {
    return false;
  }
  if (!fillAnims.has(target) && !isAtPose(box, _fillPosition, _fillQuaternion)) {
    fillAnims.set(target, { startMs: performance.now(), prevU: 0 });
  }
  return true;
}

/**
 * Advances a window's snap to fill the view, following the head as it goes, and re-bases the grab
 * so the hand carries on from where the window is.
 */
function stepViewFill(
  target: THREE.Object3D,
  box: THREE.Object3D,
  size: readonly [number, number, number],
  store: HandleStore<unknown>,
): void {
  const anim = fillAnims.get(target);
  if (anim == null) return;
  if (store.inputState.size !== 1 || viewFill(box, size) == null) {
    fillAnims.delete(target);
    return;
  }
  const now = performance.now();
  const t = Math.min(1, Math.max(0, (now - anim.startMs) / FILL_DURATION_MS));
  const u = 1 - Math.pow(1 - t, 3);
  const fraction = t >= 1 ? 1 : (u - anim.prevU) / Math.max(1e-4, 1 - anim.prevU);
  moveToward(target, box, _fillPosition, _fillQuaternion, fraction);
  store.save();
  relatchCarryOffset(target);
  anim.prevU = u;
  if (t >= 1) fillAnims.delete(target);
}

/**
 * Wraps a grab's apply: shaking the window while one hand drags it smoothly turns it upright to
 * face the head (`faceTurn.ts`), re-basing the grab along the animation so the hand carries
 * on cleanly from the new orientation without snapping. Letting go does not stop the turn
 * ({@link finishTurnOnRelease}).
 */
function withShakeToFace<T>(
  apply: (state: HandleState<unknown>, target: THREE.Object3D) => T,
  face: () => THREE.Object3D | null,
  store: () => HandleStore<unknown> | null,
): (state: HandleState<unknown>, target: THREE.Object3D) => T {
  /** Turns the window on, and makes that its pose in the grab too. */
  const step = (state: HandleState<unknown>, target: THREE.Object3D, now: number): boolean => {
    const box = face(), head = viewerHeadPose();
    if (box == null || head == null || !stepFaceTurn(target, box, head, now)) return false;
    // A release lands from this state, which was computed before the turn moved the window.
    state.current.position.copy(target.position);
    state.current.quaternion.copy(target.quaternion);
    state.current.rotation.copy(target.rotation);
    relatchCarryOffset(target);
    return true;
  };
  return (state, target) => {
    // Without a step in the frame that lets go, the turn would pause until the release has landed.
    if (state.last && state.event != null) step(state, target, performance.now());
    const result = apply(state, target);
    const now = performance.now();
    let detector = shakeDetectors.get(target);
    if (state.first || state.last || state.current.pointerAmount !== 1) detector?.reset();
    if (state.first) dropStaleFaceTurn(target, now);
    if (state.first || state.last) return result;
    const box = face();
    if (box == null || viewerHead == null || followsHandSpace(target)) return result;
    if (state.current.pointerAmount === 1 && !isFaceTurning(target)) {
      if (detector == null) {
        const isHead = trackingAnchorOf(target) === "head";
        detector = new ShakeDetector(
          isHead ? { ...DEFAULT_SHAKE, minStroke: 0.05 } : DEFAULT_SHAKE,
        );
        shakeDetectors.set(target, detector);
      }
      box.updateWorldMatrix(true, false);
      if (detector.push(box.getWorldPosition(_shakeCenter), now)) {
        startFaceTurn(target, now);
        pulseForPointerEvent(state.event, "click");
      }
    }
    if (step(state, target, now)) store()?.save();
    return result;
  };
}

/**
 * Canonical spatial-object boundary for an arbitrary subtree (from one widget to a complete OS UI).
 * It owns manipulation, push/pull, interaction hull, chrome, and spatial metadata in one place.
 * Everything a user can pick up goes in one, so that all of it is moved, resized (up to
 * `ONE_HAND_SCALE_MAX_WIDTH`) and, with an `onDismiss`, shrunk away the same way. Core UI that has
 * to stay has none.
 *
 * It is one surface to the laser, a `window` unless `userData.pointerSurface` says otherwise: the
 * nearest surface takes the ray (`pointerSurfaces.ts`).
 *
 * `wireframeMode="edges"` draws only the AABB outline and keeps a separate invisible mesh as the
 * interaction hull. `wireframeMode="mesh"` preserves the old triangle-wireframe visual.
 */
export const GrabBox = forwardRef<THREE.Group, GrabBoxProps>(function GrabBox(
  {
    width,
    height,
    depth,
    lineColor = DEFAULT_GRABBOX_LINE_COLOR,
    wireframeMode = "edges",
    shellRayPickable = true,
    interactionHull = true,
    interactionHullFilter,
    visibleChrome = true,
    grabbable = true,
    joystickPushPull = true,
    manipulationTargetRef,
    manipulationOptions,
    manipulationStoreRef,
    grabFilter,
    onSpatialFocus,
    onSpatialHoverChange,
    onDismiss,
    userData,
    children,
  },
  ref,
) {
  const boxRef = useRef<THREE.Group>(null);
  useEffect(() => {
    const box = boxRef.current;
    if (box && grabbable && (wireframeMode !== "edges" || interactionHull)) {
      return registerHandGrabTarget(box);
    }
  }, [grabbable, wireframeMode, interactionHull]);
  const globalOutlineVisible = useGrabboxOutlineVisible();
  const chromeVisible = visibleChrome && globalOutlineVisible;
  const handleStoreRef = useRef<HandleStore<unknown> | null>(null);
  const [dismissArmed, setDismissArmed] = useState(false);
  const dismissArmedRef = useRef(false);
  const sawScaleRef = useRef(false);
  const startScaleRef = useRef(1);
  const sizeAtGrabRef = useRef(0);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const setArmed = useCallback((next: boolean) => {
    if (dismissArmedRef.current === next) return;
    dismissArmedRef.current = next;
    setDismissArmed(next);
  }, []);
  useEffect(() => {
    if (onDismiss == null) setArmed(false);
  }, [onDismiss, setArmed]);
  useImperativeHandle(ref, () => boxRef.current!, []);
  // `withOneHandScale` finds the grabbing pointer through the store its state belongs to.
  const resizeStores = useMemo(() => new Map<string, HandleStore<unknown>>(), []);
  const setHandleStore = useCallback((store: HandleStore<unknown> | null) => {
    handleStoreRef.current = store;
    if (store) resizeStores.set("box", store);
    else {
      resizeStores.delete("box");
      finishReleasedTurns(resizeStores, viewerHeadPose());
    }
    if (typeof manipulationStoreRef === "function") manipulationStoreRef(store);
    else if (manipulationStoreRef != null) {
      (manipulationStoreRef as React.MutableRefObject<HandleStore<unknown> | null>).current = store;
    }
  }, [manipulationStoreRef, resizeStores]);
  const worldScale = useMemo(() => new THREE.Vector3(), []);
  const handleOptions = useMemo((): Omit<PetPlayHandleOptions<unknown>, "filter"> | undefined => {
    const { triggerResize, ...options } = manipulationOptions ?? {};
    const longestEdge = () => {
      const box = boxRef.current;
      if (box == null) return 0;
      box.updateWorldMatrix(true, false);
      box.getWorldScale(worldScale);
      return Math.max(
        Math.abs(worldScale.x) * width,
        Math.abs(worldScale.y) * height,
        Math.abs(worldScale.z) * depth,
      );
    };
    const limitSize =
      <T,>(apply: (state: HandleState<unknown>, target: THREE.Object3D) => T) =>
      (state: HandleState<unknown>, target: THREE.Object3D): T => {
        const result = apply(state, target);
        const factor = sizeLimitFactor(longestEdge(), sizeAtGrabRef.current);
        if (factor < 1 - 1e-6) target.scale.multiplyScalar(factor);
        return result;
      };
    // Also around the innermost one: a release can be applied later, from what the renderer showed.
    const ownApply = options.apply ?? defaultApply;
    let innerApply = limitSize(
      canFaceViewer(options)
        ? finishTurnOnRelease(ownApply, resizeStores, () => boxRef.current, viewerHeadPose)
        : ownApply,
    );
    let alwaysUpdate = options.alwaysUpdate;

    if (triggerResize != null) {
      const measure = {
        width: () => {
          const box = boxRef.current;
          if (box == null) return width;
          box.updateWorldMatrix(true, false);
          return width * Math.abs(box.getWorldScale(worldScale).x);
        },
        // The box geometry is centred on its group.
        center: (out: THREE.Vector3) => boxRef.current?.getWorldPosition(out) ?? out.set(0, 0, 0),
      };
      innerApply = withOneHandScale(
        innerApply,
        resizeStores,
        measure,
        triggerResize.carryWithController ?? false,
        triggerResize.smoothLaserGrab ?? true,
      );
      // The trigger resizes while the hand holds still, so apply runs every frame.
      alwaysUpdate = true;
    }

    const resize = innerApply;
    innerApply = (state, target) => {
      if (state.first) sizeAtGrabRef.current = longestEdge();
      return limitSize(resize)(state, target);
    };

    const shakeToFace = canFaceViewer(options)
      ? <T,>(apply: (state: HandleState<unknown>, target: THREE.Object3D) => T) =>
        withShakeToFace(apply, () => boxRef.current, () => handleStoreRef.current)
      : <T,>(apply: (state: HandleState<unknown>, target: THREE.Object3D) => T) => apply;
    if (onDismiss == null) {
      return { ...options, apply: shakeToFace(innerApply), alwaysUpdate };
    }

    const applyWithDismiss = (state: HandleState<unknown>, target: import("three").Object3D) => {
      const targetObj = target as unknown as THREE.Object3D;
      if (state.first) {
        sawScaleRef.current = false;
        startScaleRef.current = Math.abs(targetObj.scale.x);
        setArmed(false);
      }
      if (state.last && dismissArmedRef.current && state.event != null) {
        setArmed(false);
        sawScaleRef.current = false;
        dropFaceTurn(targetObj);
        onDismissRef.current?.();
        return;
      }

      innerApply(state, target);

      if (!state.last) {
        if (
          state.current.pointerAmount >= 2 ||
          Math.abs(Math.abs(targetObj.scale.x) - startScaleRef.current) > 1e-3
        ) {
          sawScaleRef.current = true;
        }
        if (sawScaleRef.current) {
          targetObj.updateWorldMatrix(true, false);
          targetObj.getWorldScale(worldScale);
          const worldSize = Math.max(
            Math.abs(worldScale.x) * width,
            Math.abs(worldScale.y) * height,
            Math.abs(worldScale.z) * depth,
          );
          setArmed(nextDismissArmed(dismissArmedRef.current, worldSize));
        }
      } else {
        setArmed(false);
        sawScaleRef.current = false;
      }
    };

    return {
      ...options,
      apply: shakeToFace(applyWithDismiss),
      alwaysUpdate,
    };
  }, [manipulationOptions, onDismiss, resizeStores, setArmed, width, height, depth, worldScale]);
  // Free-turning grabs pulled close in 2D snap to fill the view (`pullFillsView`).
  const canFillView = grabbable && canFaceViewer(manipulationOptions ?? {});
  const handleWheel = useCallback((event: PenWheelEvent) => {
    const store = handleStoreRef.current;
    const notches = -event.deltaY / 100;
    const step = notches * 0.08;
    const target = manipulationTargetRef?.current ?? boxRef.current;
    if (
      store != null && canFillView && target != null && boxRef.current != null &&
      store.inputState.has(event.pointerId) &&
      pullFillsView(target, boxRef.current, [width, height, depth], event.pointerId, step)
    ) {
      event.stopPropagation();
    } else if (store != null && pushPullGrab(store, event.pointerId, step)) {
      shiftCarryOffsetAlongRay(target, event.pointerId, step);
      event.stopPropagation();
    }
  }, [manipulationTargetRef, canFillView, width, height, depth]);
  const color = useMemo(() => new THREE.Color(lineColor), [lineColor]);
  useFrame((frameState, delta) => {
    viewerHead = getHeadObject(frameState.renderer, frameState.camera as THREE.Camera);
    stepReleasedTurns(resizeStores, viewerHeadPose, performance.now());
    const store = handleStoreRef.current;
    if (store == null) return;
    if (store.capturedObjects.size > 0 && cancelStaleHandleGrab(store)) return;
    const carryTarget = manipulationTargetRef?.current ?? boxRef.current;
    if (carryTarget != null && boxRef.current != null) {
      stepViewFill(carryTarget, boxRef.current, [width, height, depth], store);
    }
    if (!joystickPushPull || store.inputState.size === 0) return;
    const dt = Math.min(delta, 0.1);
    for (const pointerId of store.inputState.keys()) {
      // While the trigger resizes, the stick resizes too (`withOneHandScale`), not push/pull.
      if (isPointerOneHandScaling(pointerId)) {
        setCarryPushVelocity(carryTarget, pointerId, 0);
        continue;
      }
      const axis = readGrabPointerStickY(pointerId);
      if (axis !== 0) {
        const speed = axis * JOYSTICK_PUSH_PULL_METERS_PER_SECOND;
        const step = speed * dt;
        if (
          canFillView && carryTarget != null && boxRef.current != null &&
          pullFillsView(carryTarget, boxRef.current, [width, height, depth], pointerId, step)
        ) {
          setCarryPushVelocity(carryTarget, pointerId, 0);
        } else if (pushPullGrab(store, pointerId, step)) {
          shiftCarryOffsetAlongRay(carryTarget, pointerId, step);
          setCarryPushVelocity(carryTarget, pointerId, speed);
        } else {
          setCarryPushVelocity(carryTarget, pointerId, 0);
        }
      } else {
        setCarryPushVelocity(carryTarget, pointerId, 0);
      }
    }
  });

  const shellPointerMods = !shellRayPickable
    ? ({
      // This hull exists solely for squeeze-grab. Explicitly allow that one
      // pointer type so trigger rays always continue to the inner flat/key
      // surface instead of ending at the box depth.
      pointerEventsType: interactionHullFilter == null
        ? { allow: "grab" }
        : (pointerId: number, pointerType: string, pointerState: unknown) =>
          pointerType === "grab" && interactionHullFilter(pointerId, pointerType, pointerState),
    } as Record<string, unknown>)
    : {};

  // Hover enter/leave fires per laser sweep, including the laser-off edge.
  // Guard with a ref so repeat enters don't re-invoke the callback: parents
  // wire this straight to React state (DisplaySpatialNodeView `setHovered`),
  // and a redundant setState burns a full subtree re-render + uikit text
  // rebuild on every pointermove that happens to re-enter.
  const hoveredRef = useRef(false);
  const handleHoverEnter = useCallback(() => {
    if (hoveredRef.current) return;
    hoveredRef.current = true;
    onSpatialHoverChange?.(true);
  }, [onSpatialHoverChange]);
  const handleHoverLeave = useCallback(() => {
    if (!hoveredRef.current) return;
    hoveredRef.current = false;
    onSpatialHoverChange?.(false);
  }, [onSpatialHoverChange]);

  const box = (
    <group
      ref={boxRef}
      onWheel={penHandler(handleWheel)}
      onPointerOver={onSpatialFocus}
      onPointerEnter={handleHoverEnter}
      onPointerLeave={handleHoverLeave}
      userData={{
        pointerSurface: "window",
        ...userData,
        grabbox: true,
        grabboxSize: [width, height, depth] as const,
      }}
    >
      {wireframeMode === "edges"
        ? (
          <>
            {chromeVisible
              ? <GrabBoxFrame width={width} height={height} depth={depth} color={color} />
              : null}
            {interactionHull
              ? (
                <mesh renderOrder={-100} {...shellPointerMods}>
                  <boxGeometry args={[width, height, depth]} />
                  <meshBasicMaterial
                    depthTest
                    // The hull is only a pointer/grab proxy. It must not write
                    // invisible depth that clips controller lasers before they
                    // reach interactive children inside the box.
                    depthWrite={false}
                    colorWrite={false}
                    side={THREE.DoubleSide}
                  />
                </mesh>
              )
              : null}
          </>
        )
        : (
          <mesh {...shellPointerMods}>
            <boxGeometry args={[width, height, depth]} />
            <meshLambertMaterial
              wireframe
              color={color}
              emissive={color}
              emissiveIntensity={0.2}
              visible={chromeVisible}
              side={THREE.DoubleSide}
            />
          </mesh>
        )}
      {dismissArmed ? <DismissIndicator size={[width, height, depth]} /> : null}
      {children}
    </group>
  );
  if (!grabbable) return box;
  return (
    <PetPlayHandle
      ref={setHandleStore}
      handleRef={boxRef as unknown as React.RefObject<import("three").Object3D | null>}
      targetRef={manipulationTargetRef as React.RefObject<import("three").Object3D | null>}
      {...handleOptions}
      multitouch={handleOptions?.multitouch ?? true}
      scale={handleOptions?.scale ?? { uniform: true }}
      filter={grabFilter}
    >
      {box}
    </PetPlayHandle>
  );
});
