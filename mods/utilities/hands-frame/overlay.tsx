/** Watches both hands for the gesture and draws the frame between them. */
import React, { useEffect, useMemo, useRef } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame, useThree } from "@react-three/fiber/webgpu";
import { useXRStore } from "@react-three/xr";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { gameInputBlocking } from "@petplay/classes/environment/gameInputBlocking.ts";
import { pulseHand } from "@petplay/classes/environment/haptics.ts";
import { isHandGrabbing, setHandsBusy } from "@petplay/classes/environment/oneHandScale.ts";
import { PetplayElement } from "@petplay/classes/environment/petplayElement.tsx";
import {
  getHandOriginWorldMatrix,
  getHeadObject,
  getTrackedOriginWorldMatrix,
} from "@petplay/classes/environment/trackedOrigins.ts";
import {
  SpatialAudioProvider,
  useSpatialAudio,
} from "@petplay/classes/environment/spatialAudio.tsx";
import { COLOR as UI_COLOR } from "@petplay/classes/environment/ui/tokens.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { getHeadsetLens } from "@petplay/classes/headsetLens.ts";
import type { PetplayRenderProps } from "@petplay/classes/renderProps.ts";
import type { Shot } from "./actor.ts";
import {
  AROUND,
  beginShot,
  between,
  endShot,
  type Look,
  lookAt,
  type PendingShot,
  pendingShot,
  type Rectangle,
  windowRectangle,
  writeAround,
} from "./flash.ts";
import { registerShutter, SHUTTER } from "./shutter.ts";
import {
  CHANNEL,
  FrameGesture,
  type HandsView,
  picturePlace,
  pictureSize,
  viewBetween,
} from "./frame.ts";

const HANDS = ["left", "right"] as const;
/** The corner is this far past the controller's grip, about at the fingertips. */
const CORNER_AHEAD = 0.07;
const PRESSED = 0.5;
/** Of the frame's lines, a metre away. */
const LINE = 0.004;
const COLOR = "#5ec8ff";
const RENDER_PROPS: PetplayRenderProps = {
  overlayRole: "stereo",
  overlayKey: "hands-frame",
  dynamicOverlay: true,
  hudOverUi: true,
  hiddenInPictures: true,
  sortOrder: 3,
};
/** Top, bottom, left, right: which side of the middle, and whether it runs across. */
const SIDES = [[0, 1], [0, -1], [-1, 0], [1, 0]] as const;
/** What game input blocking takes for a hand on PetPlay's UI. */
const BLOCKER = { object: { parent: null, userData: { blockGameInput: true } } };

async function frameUp(up: boolean): Promise<void> {
  const target = await PostMan.find("hands_frame");
  if (target) PostMan.PostMessage({ target, type: "FRAMEUP", payload: up });
}

/** Resolves once the picture is there, or was not to be had. */
async function takePicture(shot: Shot): Promise<void> {
  const target = await PostMan.find("hands_frame");
  if (target) await PostMan.PostMessage({ target, type: "TAKE", payload: shot }, true);
}

/**
 * From the head to its left eye, whose view a picture has: VRChat's window shows that one. The frame
 * and the picture's window face the middle of the head instead, or they look turned away.
 */
function toLeftEye(head: THREE.Matrix4, object: THREE.Object3D): void {
  const eye = (object as THREE.ArrayCamera).cameras?.[0];
  if (eye) head.multiply(inverse.copy(object.matrixWorld).invert()).multiply(eye.matrixWorld);
}

const inverse = new THREE.Matrix4();
const seen = new THREE.Vector3();
const ahead = new THREE.Vector3();
const turned = new THREE.Quaternion();
const lineColor = new THREE.Color();
const WHITE = new THREE.Color("#ffffff");
const moving: Rectangle = {
  position: new THREE.Vector3(),
  quaternion: new THREE.Quaternion(),
  width: 0,
  height: 0,
  radius: 0,
};
const around = (triangles: (point: number, next: number) => number[]): number[] =>
  Array.from({ length: AROUND }, (_, i) => triangles(i, (i + 1) % AROUND)).flat();

function shape(points: number, index: number[]): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(points * 3), 3));
  const normals = new Float32Array(points * 3).map((_, i) => i % 3 === 2 ? 1 : 0);
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(points * 2), 2));
  geometry.setIndex(index);
  return geometry;
}

/** The sheet, the flash over it and the lines around them, which change their shape on the way. */
function makeSheet() {
  // Its last point is the middle.
  const fill = shape(AROUND + 1, around((i, next) => [AROUND, i, next]));
  const ring = shape(
    2 * AROUND,
    around((i, next) => [i, AROUND + i, AROUND + next, i, AROUND + next, next]),
  );
  const layer = (geometry: THREE.BufferGeometry, color: string, z: number) => {
    const material = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.z = z;
    mesh.frustumCulled = false;
    Object.assign(mesh, { pointerEvents: "none" });
    return mesh;
  };
  const sheet = layer(fill, UI_COLOR.ground, 0);
  const flash = layer(fill, "#ffffff", 0.0005);
  const lines = layer(ring, COLOR, 0.001);
  const drawn = { width: 0, height: 0, radius: 0 };
  return {
    meshes: [sheet, flash, lines],
    /** In metres. */
    resize({ width, height, radius }: Rectangle, line: number) {
      if (drawn.width === width && drawn.height === height && drawn.radius === radius) return;
      Object.assign(drawn, { width, height, radius });
      writeAround(fill.attributes.position.array, 0, width, height, radius);
      writeAround(ring.attributes.position.array, 0, width, height, radius);
      const outer = radius > 0 ? radius + line : 0;
      writeAround(
        ring.attributes.position.array,
        AROUND,
        width + 2 * line,
        height + 2 * line,
        outer,
      );
      for (const geometry of [fill, ring]) {
        geometry.attributes.position.needsUpdate = true;
        geometry.computeBoundingSphere();
        geometry.computeBoundingBox();
      }
    },
    paint(look: Look) {
      lineColor.set(COLOR).lerp(WHITE, look.white);
      for (
        const [mesh, opacity] of [
          [sheet, look.sheet],
          [flash, look.flash * 0.9],
          [lines, look.lines],
        ] as const
      ) {
        const { material } = mesh;
        mesh.visible = opacity > 0.004;
        const recolored = mesh === lines && !material.color.equals(lineColor);
        if (material.opacity === opacity && !recolored) continue;
        material.opacity = opacity;
        if (recolored) material.color.copy(lineColor);
        // The renderer looks at a material again only then.
        material.needsUpdate = true;
      }
    },
    dispose() {
      fill.dispose();
      ring.dispose();
      for (const { material } of [sheet, flash, lines]) material.dispose();
    },
  };
}

export function HandsFrame() {
  // What mods add to the scene is outside of the scene's own provider.
  return (
    <SpatialAudioProvider>
      <Frame />
    </SpatialAudioProvider>
  );
}

function Frame() {
  const camera = useThree((s) => s.camera);
  const renderer = useThree((s) => s.renderer);
  const xrStore = useXRStore();
  const gesture = useMemo(() => new FrameGesture(), []);
  const root = useRef<THREE.Group>(null);
  const sides = useRef<(THREE.Mesh | null)[]>([]);
  const sheetRoot = useRef<THREE.Group>(null);
  const sheet = useMemo(makeSheet, []);
  const audio = useSpatialAudio();
  const wasOn = useRef(false);
  const temp = useMemo(() => ({
    head: new THREE.Matrix4(),
    hand: new THREE.Matrix4(),
    left: new THREE.Vector3(),
    right: new THREE.Vector3(),
    eye: new THREE.Vector3(),
  }), []);

  useEffect(() => void registerShutter(), []);
  useEffect(() => () => sheet.dispose(), [sheet]);
  useEffect(() => {
    const pointer = {
      getEnabled: () => gesture.mode !== "off",
      getIntersection: () => undefined,
      getPointerCapture: () => BLOCKER,
    };
    const undo = [
      ...HANDS.map((hand) => gameInputBlocking.register(pointer, hand)),
      onModMessage(CHANNEL, () => gesture.toggle()),
    ];
    return () => {
      undo.forEach((run) => run());
      setHandsBusy(false);
    };
  }, [gesture]);

  useFrame(() => {
    const group = root.current;
    if (!group) return;
    const { head, hand: matrix, left, right, eye } = temp;
    const pressed = { left: null, right: null } as Record<
      typeof HANDS[number],
      { trigger: boolean; grip: boolean } | null
    >;
    for (const { inputSource } of xrStore.getState().inputSourceStates) {
      const { handedness, gamepad } = inputSource;
      if ((handedness !== "left" && handedness !== "right") || !gamepad) continue;
      pressed[handedness] = {
        trigger: (gamepad.buttons[0]?.value ?? 0) > PRESSED,
        grip: (gamepad.buttons[1]?.value ?? 0) > PRESSED,
      };
    }
    let tracked = pressed.left !== null && pressed.right !== null;
    for (const hand of HANDS) {
      if (!getHandOriginWorldMatrix(`${hand}-hand`, matrix)) tracked = false;
      temp[hand].set(0, 0, -CORNER_AHEAD).applyMatrix4(matrix);
    }
    const headObject = getHeadObject(renderer, camera);
    getTrackedOriginWorldMatrix("head", headObject, head);
    eye.setFromMatrixPosition(head);
    inverse.copy(head).invert();
    const inView = [left, right].every((corner) => {
      const { x, y, z } = seen.copy(corner).applyMatrix4(inverse);
      return z < 0 && Math.hypot(x, y) < -z;
    });

    if (!tracked) gesture.mode = "off";
    const take = tracked && gesture.step(performance.now(), {
      left: pressed.left!,
      right: pressed.right!,
      distance: left.distanceTo(right),
      inView,
      // While the frame is up this says yes for its own sake, and is not asked.
      grabbing: isHandGrabbing("left") || isHandGrabbing("right"),
    });
    const on = gesture.mode !== "off";
    const view = on || take ? viewBetween(head, left, right) : null;
    if (on !== wasOn.current) {
      wasOn.current = on;
      setHandsBusy(on);
      if (on || !take) void frameUp(on);
      if (on) { for (const hand of HANDS) pulseHand(hand, "hover"); }
    }
    if (take && view) toLeftEye(head, headObject);
    const seenByEye = take && view ? viewBetween(head, left, right) : null;
    if (view && seenByEye) {
      for (const hand of HANDS) pulseHand(hand, "click");
      const lens = getHeadsetLens();
      const depth = depthOfHands(view.quaternion);
      const shot: Shot = {
        at: Date.now(),
        eye: lens && { quaternion: turned.setFromRotationMatrix(head).toArray(), lens },
        position: seen.setFromMatrixPosition(head).toArray(),
        quaternion: seenByEye.quaternion.toArray() as [number, number, number, number],
        fovYDeg: THREE.MathUtils.radToDeg(2 * Math.atan(seenByEye.halfHeight)),
        ...pictureSize(seenByEye),
        place: picturePlace(eye, { ...seenByEye, quaternion: view.quaternion }, depth),
      };
      const from: Rectangle = {
        position: eye.clone().addScaledVector(ahead, depth),
        quaternion: view.quaternion.clone(),
        width: 2 * view.halfWidth * depth,
        height: 2 * view.halfHeight * depth,
        radius: 0,
      };
      const pending = {
        at: performance.now(),
        taken: shot.at,
        from,
        to: windowRectangle(shot.place),
      };
      beginShot(pending);
      audio?.playAtObject(SHUTTER, group, from.position.toArray());
      takePicture(shot).catch(() => {}).finally(() => endShot(shot.at, performance.now()));
    } else if (take) void frameUp(false);
    group.visible = on && view !== null;
    if (on && view) place(group, view);
    showShot(on ? null : pendingShot(performance.now()));
  });

  function showShot(shot: PendingShot | null) {
    const group = sheetRoot.current;
    if (!group) return;
    group.visible = shot !== null;
    if (!shot) return;
    const look = lookAt(shot, performance.now());
    const at = between(shot.from, shot.to, look.moved, moving);
    group.position.copy(at.position);
    group.quaternion.copy(at.quaternion);
    sheet.resize(at, LINE * at.position.distanceTo(temp.eye));
    sheet.paint(look);
  }

  /** How far ahead the hands are, on the way to the middle of the frame. */
  function depthOfHands(quaternion: THREE.Quaternion): number {
    const { left, right, eye } = temp;
    ahead.set(0, 0, -1).applyQuaternion(quaternion);
    return seen.addVectors(left, right).multiplyScalar(0.5).sub(eye).dot(ahead);
  }

  function place(group: THREE.Group, { quaternion, halfWidth, halfHeight }: HandsView) {
    // As deep as the hands are, so that the corners are at them.
    const distance = depthOfHands(quaternion);
    group.position.copy(temp.eye).addScaledVector(ahead, distance);
    group.quaternion.copy(quaternion);
    group.scale.setScalar(distance);
    // The lines are around the picture, not in it.
    const x = halfWidth + LINE / 2;
    const y = halfHeight + LINE / 2;
    SIDES.forEach(([sideX, sideY], index) => {
      const mesh = sides.current[index];
      if (!mesh) return;
      mesh.position.set(sideX * x, sideY * y, 0);
      mesh.scale.set(sideX ? LINE : 2 * x + LINE, sideY ? LINE : 2 * y + LINE, LINE);
    });
  }

  return (
    <PetplayElement renderProps={RENDER_PROPS}>
      <group ref={root} visible={false}>
        {SIDES.map((_, index) => (
          <mesh
            key={index}
            ref={(mesh: THREE.Mesh | null) => {
              sides.current[index] = mesh;
            }}
            {...({ pointerEvents: "none" } as Record<string, unknown>)}
          >
            <boxGeometry args={[1, 1, 1]} />
            <meshBasicMaterial color={COLOR} toneMapped={false} />
          </mesh>
        ))}
      </group>
      <group ref={sheetRoot} visible={false}>
        {sheet.meshes.map((mesh) => <primitive key={mesh.id} object={mesh} />)}
      </group>
    </PetplayElement>
  );
}
