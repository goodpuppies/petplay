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
import { useSpatialAudio } from "@petplay/classes/environment/spatialAudio.tsx";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { getHeadsetLens } from "@petplay/classes/headsetLens.ts";
import type { PetplayRenderProps } from "@petplay/classes/renderProps.ts";
import type { Shot } from "./actor.ts";
import {
  beginShot,
  between,
  endShot,
  lookAt,
  pendingShot,
  placeRectangle,
  type Rectangle,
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
/** How much of what is behind them the sheet and the flash cover at most. */
const SHEET = 0.85, FLASH = 0.9;
const moving: Rectangle = {
  position: new THREE.Vector3(),
  quaternion: new THREE.Quaternion(),
  width: 0,
  height: 0,
};
/** Behind the lines, the flash before the sheet; a metre away. */
const LAYERS = [["#101014", -0.004], ["#ffffff", -0.002]] as const;

export function HandsFrame() {
  const camera = useThree((s) => s.camera);
  const renderer = useThree((s) => s.renderer);
  const xrStore = useXRStore();
  const gesture = useMemo(() => new FrameGesture(), []);
  const root = useRef<THREE.Group>(null);
  const sides = useRef<(THREE.Mesh | null)[]>([]);
  const sheet = useRef<THREE.Mesh>(null);
  const flash = useRef<THREE.Mesh>(null);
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
      };
      const pending = {
        at: performance.now(),
        taken: shot.at,
        from,
        to: placeRectangle(shot.place),
      };
      beginShot(pending);
      audio?.playAtObject(SHUTTER, group, from.position.toArray());
      takePicture(shot).catch(() => {}).finally(() => endShot(shot.at));
    } else if (take) void frameUp(false);
    const shotNow = on ? null : pendingShot();
    group.visible = (on && view !== null) || shotNow !== null;
    if (on && view) place(group, view);
    else if (shotNow) {
      const look = lookAt(performance.now() - shotNow.at);
      const at = between(shotNow.from, shotNow.to, look.moved, moving);
      const distance = at.position.distanceTo(eye);
      group.position.copy(at.position);
      group.quaternion.copy(at.quaternion);
      group.scale.setScalar(distance);
      outline(at.width / distance / 2, at.height / distance / 2);
      paint(look.lines, look.sheet * SHEET, look.flash * FLASH);
      sheet.current?.scale.set(at.width / distance, at.height / distance, 1);
      flash.current?.scale.set(at.width / distance, at.height / distance, 1);
    }
  });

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
    outline(halfWidth, halfHeight);
    paint(0, 0, 0);
  }

  /** Colours the lines, 0 to 1 towards white, and shows the sheet and the flash this much. */
  function paint(white: number, sheetOpacity: number, flashOpacity: number) {
    lineColor.set(COLOR).lerp(WHITE, white);
    for (const mesh of sides.current) {
      if (!mesh) continue;
      const material = mesh.material as THREE.MeshBasicMaterial;
      if (material.color.equals(lineColor)) continue;
      material.color.copy(lineColor);
      // The renderer looks at a material again only then.
      material.needsUpdate = true;
    }
    const layers = [[sheet.current, sheetOpacity], [flash.current, flashOpacity]] as const;
    for (const [mesh, opacity] of layers) {
      if (!mesh) continue;
      mesh.visible = opacity > 0.01;
      const material = mesh.material as THREE.MeshBasicMaterial;
      if (material.opacity === opacity) continue;
      material.opacity = opacity;
      material.needsUpdate = true;
    }
  }

  function outline(halfWidth: number, halfHeight: number) {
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
        {LAYERS.map(([color, z], index) => (
          <mesh
            key={color}
            ref={index === 0 ? sheet : flash}
            position={[0, 0, z]}
            visible={false}
            {...({ pointerEvents: "none" } as Record<string, unknown>)}
          >
            <planeGeometry args={[1, 1]} />
            <meshBasicMaterial
              color={color}
              transparent
              opacity={0}
              depthWrite={false}
              toneMapped={false}
            />
          </mesh>
        ))}
      </group>
    </PetplayElement>
  );
}
