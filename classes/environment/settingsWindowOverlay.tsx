/**
 * World-space floating Settings Window for VR (`SettingsWindow` inside a standard `GrabBox`).
 *
 * Opens in front of the user's head (~1.15 m out, level yaw, +Z facing the user) whenever the
 * Settings button on the wrist menu is pressed, uses the same `GrabBox` system as displays and
 * the keyboard (grab/reposition/scale with squeeze, trigger rays press UI controls), and includes
 * a depth-only occluder plane so background geometry stays behind it.
 */
import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useThree } from "@react-three/fiber/webgpu";
import { GrabBox, GRABBOX_CHROME_THICKNESS } from "./grabbox.tsx";
import {
  SETTINGS_WINDOW_HEIGHT,
  SETTINGS_WINDOW_WIDTH,
  SettingsWindow,
} from "./ui/settingsWindow.tsx";
import {
  getExternalSettingsHeadPose,
  setSettingsWindowOpen,
  useExternalSettingsActive,
  useSettingsWindowOpen,
} from "./settingsWindowStore.ts";
import { placeInFrontOfGaze } from "./gazePlacement.ts";

/** Metres per uikit pixel in VR (~0.88 m × 0.56 m floating window). */
const VR_PIXEL_SIZE = 0.00085;
const WINDOW_WIDTH_M = SETTINGS_WINDOW_WIDTH * VR_PIXEL_SIZE;
const WINDOW_HEIGHT_M = SETTINGS_WINDOW_HEIGHT * VR_PIXEL_SIZE;
const WINDOW_DEPTH_M = 0.025;
const SPAWN_DISTANCE_M = 1.15;
const SPAWN_DROP_M = -0.05;

const _headPos = new THREE.Vector3();
const _headQuat = new THREE.Quaternion();

export type SettingsWindowOverlayProps = {
  /** Pre-mount at startup (used by `petplay/settingsUi.tsx` to warm-mount off-thread at boot). */
  eagerMount?: boolean;
  /** True when rendered inside the dedicated `settingsUi` actor (ignores external delegation). */
  isHostActor?: boolean;
  /** Optional dismiss callback override (used by `settingsUi` to notify `webxr`). */
  onDismiss?: () => void;
};

export function SettingsWindowOverlay(
  { eagerMount = false, isHostActor = false, onDismiss }: SettingsWindowOverlayProps = {},
) {
  const delegated = useExternalSettingsActive();
  const open = useSettingsWindowOpen();
  // Lazy-mount on first open inside `webxr` so startup pays nothing, then keep mounted and toggle
  // visibility instead of unmounting/remounting ~50 uikit cells and MSDF text geometries.
  // Inside `settingsUi`, `eagerMount` warms the tree off-thread at boot.
  const [hasOpened, setHasOpened] = useState(eagerMount || open);
  useEffect(() => {
    if (open && !hasOpened) setHasOpened(true);
  }, [open, hasOpened]);

  const groupRef = useRef<THREE.Group>(null);
  const camera = useThree((state) => state.camera);
  const renderer = useThree((state) => state.renderer);

  // Place cleanly in front of the user's gaze each time the window is opened.
  useEffect(() => {
    if ((!isHostActor && delegated) || !open || !hasOpened) return;
    const node = groupRef.current;
    if (!node) return;

    const externalHead = getExternalSettingsHeadPose();
    if (externalHead) {
      _headPos.set(externalHead.position[0], externalHead.position[1], externalHead.position[2]);
      _headQuat.set(
        externalHead.quaternion[0],
        externalHead.quaternion[1],
        externalHead.quaternion[2],
        externalHead.quaternion[3],
      );
    } else {
      const xr = (renderer as unknown as {
        xr?: { getCamera?: (cam: THREE.Camera) => THREE.Camera };
      }).xr;
      const head = Deno.args.includes("--desktop")
        ? camera
        : xr?.getCamera?.(camera as unknown as THREE.Camera) ?? camera;
      head.updateWorldMatrix(true, false);
      head.getWorldPosition(_headPos);
      head.getWorldQuaternion(_headQuat);
    }

    // Account for full 3D gaze (including lying down / looking up) without zenith gimbal lock.
    placeInFrontOfGaze(
      _headPos,
      _headQuat,
      SPAWN_DISTANCE_M,
      SPAWN_DROP_M,
      node.position,
      node.quaternion,
    );
    node.scale.setScalar(1);
    node.updateMatrixWorld(true);
  }, [isHostActor, delegated, open, hasOpened, camera, renderer]);

  if (!isHostActor && delegated) return null;
  if (!hasOpened) return null;

  const dismiss = onDismiss ?? (() => setSettingsWindowOpen(false));

  return (
    <group
      ref={groupRef}
      visible={open}
      userData={{ settingsWindowOverlay: true, blockGameInput: open }}
      {...({ pointerEventsOrder: 20, intersectChildren: open } as Record<string, unknown>)}
    >
      <GrabBox
        manipulationTargetRef={groupRef}
        manipulationOptions={{ triggerResize: { carryWithController: true } }}
        width={WINDOW_WIDTH_M}
        height={WINDOW_HEIGHT_M}
        depth={WINDOW_DEPTH_M}
        shellRayPickable={false}
        onDismiss={dismiss}
        grabFilter={(event) => event.pointerType !== "ray" && event.pointerType !== "poker"}
      >
        <group
          userData={{ bridge: { kind: "skip" } }}
          {...({ pointerEventsType: { deny: "grab" } } as Record<string, unknown>)}
        >
          <SettingsWindow
            pixelSize={VR_PIXEL_SIZE}
            onClose={dismiss}
          />
        </group>
        {/* Depth-only occluder so rear grab-box bars and world geometry stay behind the window. */}
        <mesh
          position={[0, 0, -WINDOW_DEPTH_M / 2 + GRABBOX_CHROME_THICKNESS]}
          renderOrder={-100}
          {...({ pointerEvents: "none" } as Record<string, unknown>)}
        >
          <planeGeometry args={[WINDOW_WIDTH_M, WINDOW_HEIGHT_M]} />
          <meshBasicMaterial
            depthTest
            depthWrite
            colorWrite={false}
            side={THREE.DoubleSide}
          />
        </mesh>
      </GrabBox>
    </group>
  );
}
