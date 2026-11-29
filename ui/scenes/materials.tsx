/**
 * Minimal UIKit material study stage:
 *   - Pure black background (no studio chrome)
 *   - A single square created by uikit with a sample chrome material fill
 *   - Perspective 3D orbit controls (left-drag orbit, wheel zoom, right/shift-drag pan, dblclick reset)
 */
import React, { useEffect, useRef } from "react";
import * as THREE from "three";
import { useFrame, useThree } from "@react-three/fiber/webgpu";
import { Container } from "../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { UiImage } from "../../classes/environment/ui/image.tsx";
import type { PreviewSceneProps } from "./index.ts";

const SQUARE_SIZE = 320;
const SQUARE_RADIUS = 0;
const INITIAL_DISTANCE = 720;
const MIN_DISTANCE = 180;
const MAX_DISTANCE = 2400;
const FOV_DEG = 45;

type OrbitState = {
  azimuth: number;
  elevation: number;
  distance: number;
  targetAzimuth: number;
  targetElevation: number;
  targetDistance: number;
  panX: number;
  panY: number;
  targetPanX: number;
  targetPanY: number;
  dragging: "none" | "orbit" | "pan";
  lastX: number;
  lastY: number;
};

function makeInitialOrbit(): OrbitState {
  return {
    azimuth: 0.24,
    elevation: 0.12,
    distance: INITIAL_DISTANCE,
    targetAzimuth: 0.24,
    targetElevation: 0.12,
    targetDistance: INITIAL_DISTANCE,
    panX: 0,
    panY: 0,
    targetPanX: 0,
    targetPanY: 0,
    dragging: "none",
    lastX: 0,
    lastY: 0,
  };
}

export function MaterialsScene(_props: PreviewSceneProps) {
  const set = useThree((s) => s.set);
  const get = useThree((s) => s.get);
  const renderer = useThree((s) => s.renderer);
  const size = useThree((s) => s.size);

  const orbitRef = useRef<OrbitState>(makeInitialOrbit());
  const perspectiveRef = useRef<THREE.PerspectiveCamera | null>(null);

  // Swap r3f's active camera to a real PerspectiveCamera while this scene is mounted,
  // and restore the default OrthographicCamera on unmount.
  useEffect(() => {
    const prevCamera = get().camera;
    const aspect = Math.max(1, get().size.width) / Math.max(1, get().size.height);
    const persp = new THREE.PerspectiveCamera(FOV_DEG, aspect, 1, 10000);
    persp.position.set(0, 0, INITIAL_DISTANCE);
    persp.lookAt(0, 0, 0);
    persp.updateProjectionMatrix();
    persp.updateMatrixWorld(true);
    perspectiveRef.current = persp;
    set({ camera: persp });
    return () => {
      perspectiveRef.current = null;
      set({ camera: prevCamera });
    };
  }, [get, set]);

  // Attach pointer + wheel listeners directly to the headless TabCanvas for orbit controls.
  useEffect(() => {
    const dom = (renderer as { domElement?: EventTarget } | undefined)?.domElement;
    if (!dom) return;
    const orbit = orbitRef.current;

    const onPointerDown = (raw: Event) => {
      const e = raw as PointerEvent;
      orbit.lastX = e.clientX;
      orbit.lastY = e.clientY;
      orbit.dragging = e.button === 2 || e.shiftKey ? "pan" : "orbit";
    };

    const onPointerMove = (raw: Event) => {
      if (orbit.dragging === "none") return;
      const e = raw as PointerEvent;
      const dx = e.clientX - orbit.lastX;
      const dy = e.clientY - orbit.lastY;
      orbit.lastX = e.clientX;
      orbit.lastY = e.clientY;

      if (orbit.dragging === "orbit") {
        orbit.targetAzimuth -= dx * 0.007;
        orbit.targetElevation = Math.max(
          -Math.PI * 0.48,
          Math.min(Math.PI * 0.48, orbit.targetElevation + dy * 0.007),
        );
      } else {
        const panScale = orbit.targetDistance * 0.0014;
        orbit.targetPanX -= dx * panScale;
        orbit.targetPanY += dy * panScale;
      }
    };

    const onPointerUp = () => {
      orbit.dragging = "none";
    };

    const onWheel = (raw: Event) => {
      const e = raw as WheelEvent;
      // Normalize DOM_DELTA_LINE (1) and DOM_DELTA_PAGE (2) to pixel units.
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      const factor = Math.exp(dy * 0.0014);
      orbit.targetDistance = Math.max(
        MIN_DISTANCE,
        Math.min(MAX_DISTANCE, orbit.targetDistance * factor),
      );
    };

    const onDblClick = () => {
      orbit.targetAzimuth = 0;
      orbit.targetElevation = 0;
      orbit.targetDistance = INITIAL_DISTANCE;
      orbit.targetPanX = 0;
      orbit.targetPanY = 0;
    };

    dom.addEventListener("pointerdown", onPointerDown);
    dom.addEventListener("pointermove", onPointerMove);
    dom.addEventListener("pointerup", onPointerUp);
    dom.addEventListener("pointercancel", onPointerUp);
    dom.addEventListener("pointerleave", onPointerUp);
    dom.addEventListener("wheel", onWheel);
    dom.addEventListener("dblclick", onDblClick);
    return () => {
      dom.removeEventListener("pointerdown", onPointerDown);
      dom.removeEventListener("pointermove", onPointerMove);
      dom.removeEventListener("pointerup", onPointerUp);
      dom.removeEventListener("pointercancel", onPointerUp);
      dom.removeEventListener("pointerleave", onPointerUp);
      dom.removeEventListener("wheel", onWheel);
      dom.removeEventListener("dblclick", onDblClick);
    };
  }, [renderer]);

  // Apply damped perspective orbit camera each frame; `ui/studio.tsx` streams its matrices to the browser.
  useFrame((_state, delta) => {
    const persp = perspectiveRef.current;
    if (!persp) return;
    const orbit = orbitRef.current;
    const damp = 1 - Math.exp(-Math.min(delta, 0.1) * 14);
    orbit.azimuth += (orbit.targetAzimuth - orbit.azimuth) * damp;
    orbit.elevation += (orbit.targetElevation - orbit.elevation) * damp;
    orbit.distance += (orbit.targetDistance - orbit.distance) * damp;
    orbit.panX += (orbit.targetPanX - orbit.panX) * damp;
    orbit.panY += (orbit.targetPanY - orbit.panY) * damp;

    const aspect = Math.max(1, size.width) / Math.max(1, size.height);
    if (Math.abs(persp.aspect - aspect) > 1e-4) {
      persp.aspect = aspect;
      persp.updateProjectionMatrix();
    }

    const cosEl = Math.cos(orbit.elevation);
    const x = orbit.panX + orbit.distance * cosEl * Math.sin(orbit.azimuth);
    const y = orbit.panY + orbit.distance * Math.sin(orbit.elevation);
    const z = orbit.distance * cosEl * Math.cos(orbit.azimuth);
    persp.position.set(x, y, z);
    persp.up.set(0, 1, 0);
    persp.lookAt(orbit.panX, orbit.panY, 0);
    persp.updateMatrixWorld(true);
  });

  return (
    <group position={[0, 0, 0]}>
      <Container
        pixelSize={1}
        width={SQUARE_SIZE}
        height={SQUARE_SIZE}
        borderRadius={SQUARE_RADIUS}
        backgroundOpacity={0}
      >
        <UiImage
          shader="glass-chrome"
          width={SQUARE_SIZE}
          height={SQUARE_SIZE}
          radius={SQUARE_RADIUS}
        />
      </Container>
    </group>
  );
}
