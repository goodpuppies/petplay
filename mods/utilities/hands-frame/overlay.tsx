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
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import type { PetplayRenderProps } from "@petplay/classes/renderProps.ts";
import type { PictureCamera } from "@petplay/classes/scenePicture.ts";
import { CHANNEL, FrameGesture, type HandsView, pictureSize, viewBetween } from "./frame.ts";

const HANDS = ["left", "right"] as const;
/** The corner is this far past the controller's grip, about at the fingertips. */
const CORNER_AHEAD = 0.07;
const PRESSED = 0.5;
const PREPARE_EVERY_MS = 1000;
/** Of the frame's lines, a metre away. */
const LINE = 0.004;
const COLOR = "#5ec8ff";
const BACKGROUND = [27, 29, 34, 255] as const;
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

async function tell(type: string, payload: unknown = null): Promise<void> {
  const target = await PostMan.find("hands_frame");
  if (target) PostMan.PostMessage({ target, type, payload });
}

function isShown(object: THREE.Object3D): boolean {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    if (!node.visible) return false;
  }
  return true;
}

const ray = new THREE.Ray();
const localRay = new THREE.Ray();
const inverse = new THREE.Matrix4();
const front = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
const hit = new THREE.Vector3();

/** How far along `ray` the nearest of `windows` is, so that both eyes see the frame lie on it. */
function windowDistance(windows: readonly THREE.Object3D[]): number | null {
  let nearest: number | null = null;
  for (const object of windows) {
    const size = object.userData.grabboxSize as readonly number[] | undefined;
    if (!size || !isShown(object)) continue;
    localRay.copy(ray).applyMatrix4(inverse.copy(object.matrixWorld).invert());
    if (!localRay.intersectPlane(front, hit)) continue;
    if (Math.abs(hit.x) > size[0]! / 2 || Math.abs(hit.y) > size[1]! / 2) continue;
    const distance = hit.applyMatrix4(object.matrixWorld).distanceTo(ray.origin);
    if (nearest === null || distance < nearest) nearest = distance;
  }
  return nearest;
}

export function HandsFrame() {
  const camera = useThree((s) => s.camera);
  const renderer = useThree((s) => s.renderer);
  const scene = useThree((s) => s.scene);
  const xrStore = useXRStore();
  const gesture = useMemo(() => new FrameGesture(), []);
  const root = useRef<THREE.Group>(null);
  const sides = useRef<(THREE.Mesh | null)[]>([]);
  const windows = useRef<THREE.Object3D[]>([]);
  const wasOn = useRef(false);
  const preparedAt = useRef(0);
  const temp = useMemo(() => ({
    head: new THREE.Matrix4(),
    hand: new THREE.Matrix4(),
    left: new THREE.Vector3(),
    right: new THREE.Vector3(),
    eye: new THREE.Vector3(),
  }), []);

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
    getTrackedOriginWorldMatrix("head", getHeadObject(renderer, camera), head);
    eye.setFromMatrixPosition(head);
    inverse.copy(head).invert();
    const inView = [left, right].every((corner) => {
      const { x, y, z } = hit.copy(corner).applyMatrix4(inverse);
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
      if (on) {
        windows.current = [];
        scene.traverse((object) => {
          if (object.userData.grabboxSize) windows.current.push(object);
        });
        for (const hand of HANDS) pulseHand(hand, "hover");
      }
    }
    if (on && performance.now() - preparedAt.current > PREPARE_EVERY_MS) {
      preparedAt.current = performance.now();
      void tell("PREPARE");
    }
    if (take && view) {
      for (const hand of HANDS) pulseHand(hand, "click");
      const picture: PictureCamera = {
        position: eye.toArray(),
        quaternion: view.quaternion.toArray() as [number, number, number, number],
        fovYDeg: THREE.MathUtils.radToDeg(2 * Math.atan(view.halfHeight)),
        ...pictureSize(view),
        background: BACKGROUND,
      };
      void tell("TAKE", picture);
    }
    group.visible = on && view !== null;
    if (on && view) place(group, view);
  });

  function place(group: THREE.Group, { quaternion, halfWidth, halfHeight }: HandsView) {
    const { left, right, eye } = temp;
    ray.origin.copy(eye);
    ray.direction.set(0, 0, -1).applyQuaternion(quaternion);
    const distance = windowDistance(windows.current) ??
      (left.distanceTo(eye) + right.distanceTo(eye)) / 2;
    group.position.copy(ray.origin).addScaledVector(ray.direction, distance);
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
    </PetplayElement>
  );
}
