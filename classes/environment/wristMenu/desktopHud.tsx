/**
 * The wrist menu in the lab's 2D mode, where a mouse drives the controllers from a flat view of
 * the stream (`markdown/lab/README.md`). A wrist there is somewhere in front of the eye, not in
 * view, so the panel is head-locked in the bottom-right corner (`cornerWristHud`) instead, where
 * the mouse's controller can click it.
 *
 * 2D mode is read off the controllers themselves: the 2D controller switches both to the
 * driver's hidden render models (`petplay_touch_hidden_*`), and asks for IPD 0, so a head-locked
 * panel sits where it was placed in whichever eye the page shows.
 */
import React, { useRef, useSyncExternalStore } from "react";
import * as THREE from "three/webgpu";
import { createPortal, useFrame, useThree } from "@react-three/fiber/webgpu";
import { getControllerModel, type LaserHand, subscribeLaserOffsets } from "../laserOffset.ts";
import { cornerWristHud } from "./hud.ts";
import { getHeadsetLens } from "../../headsetLens.ts";
import { WristMenuPanel } from "./logic.tsx";

export function isDesktopDrivenModel(model: string | null): boolean {
  // OpenVR reports driver render models as `{petplay}petplay_touch_hidden_left`.
  return model?.includes("petplay_touch_hidden_") ?? false;
}

/** Is this hand's controller driven by the lab's 2D controller (a mouse)? */
export function useDesktopDriven(hand: LaserHand): boolean {
  return useSyncExternalStore(
    subscribeLaserOffsets,
    () => isDesktopDrivenModel(getControllerModel(hand)),
  );
}

const IDENTITY: { position: [number, number, number]; rotation: [number, number, number]; scale: [number, number, number] } = {
  position: [0, 0, 0],
  rotation: [0, 0, 0],
  scale: [1, 1, 1],
};
const RADIANS_TO_DEGREES = 180 / Math.PI;

/** The wrist menu, head-locked in the view's bottom-right corner. */
export function WristMenuHeadHud({ actorId }: { actorId?: string | null }) {
  const scene = useThree((state) => state.scene);
  const root = useRef<THREE.Group>(null);
  const mount = useRef<THREE.Group>(null);
  const inverse = useRef(new THREE.Matrix4());
  useFrame((state) => {
    const group = root.current, inner = mount.current;
    if (!group || !inner) return;
    // The renderer is three's WebGPURenderer; r3f's types call it WebGLRenderer.
    const xr = (state.renderer as unknown as {
      xr: { isPresenting: boolean; getCamera(): THREE.Camera };
    }).xr;
    const head = xr.isPresenting ? xr.getCamera() : state.camera;
    head.updateWorldMatrix(true, false);
    if (group.parent) inverse.current.copy(group.parent.matrixWorld).invert();
    else inverse.current.identity();
    group.matrix.copy(inverse.current).multiply(head.matrixWorld);
    // Sized from the headset's own lens (what the stream shows), not PetPlay's wider render
    // lens: a share of the view's height, whatever the eyes are.
    const lens = getHeadsetLens();
    if (lens) {
      const vertical = (lens.up + lens.down) / 2, horizontal = (lens.left + lens.right) / 2;
      const t = cornerWristHud(2 * Math.atan(vertical) * RADIANS_TO_DEGREES, horizontal / vertical);
      inner.position.fromArray(t.position);
      inner.scale.fromArray(t.scale);
    }
    group.updateMatrixWorld(true);
  });
  return createPortal(
    <group ref={root} matrixAutoUpdate={false} userData={{ renderTrackingAnchor: "head" }}>
      <group ref={mount}>
        <WristMenuPanel attachedToController={false} transform={IDENTITY} actorId={actorId} />
      </group>
    </group>,
    scene,
  );
}
