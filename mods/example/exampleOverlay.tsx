/**
 * A standalone, custom-styled floating VR panel mounted directly into PetPlay's 3D scene via
 * `sceneOverlays.set(...)` (`inWebxr.ts`).
 *
 * Demonstrates that mods are not limited to PetPlay's Settings window or visual theme: this card
 * uses its own light parchment palette, a grabbable `GrabBox`, and a 3D Three.js diamond mesh.
 */
import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame, useThree } from "@react-three/fiber/webgpu";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { GrabBox, GRABBOX_CHROME_THICKNESS } from "@petplay/classes/environment/grabbox.tsx";
import { placeInFrontOfGaze } from "@petplay/classes/environment/gazePlacement.ts";
import { Text } from "@petplay/classes/environment/ui/text.tsx";
import { getAgentReplBaseUrl } from "@petplay/classes/utils.ts";

const PIXEL_SIZE = 0.00085;
const W = 520;
const H = 260;
const W_M = W * PIXEL_SIZE;
const H_M = H * PIXEL_SIZE;
const DEPTH_M = 0.022;

const _headPos = new THREE.Vector3();
const _headQuat = new THREE.Quaternion();

function SpinningDiamond({ x, y }: { x: number; y: number }) {
  const ref = useRef<THREE.Mesh>(null);
  useFrame((_state, delta) => {
    if (ref.current) ref.current.rotation.y += delta * 1.4;
  });
  return (
    <mesh
      ref={ref}
      position={[x, y, 0.012]}
      rotation={[0, 0, Math.PI / 4]}
      {...({ pointerEvents: "none" } as Record<string, unknown>)}
    >
      <octahedronGeometry args={[0.018, 0]} />
      <meshStandardMaterial color="#c8963e" metalness={0.65} roughness={0.25} />
    </mesh>
  );
}

export function ExampleOverlay() {
  const [open, setOpen] = useState(false);
  const [clicks, setClicks] = useState(0);
  const groupRef = useRef<THREE.Group>(null);
  const placed = useRef(false);
  const camera = useThree((s) => s.camera);
  const renderer = useThree((s) => s.renderer);

  // Sync open/closed state with `mod_example` actor so the Settings page can toggle this window.
  useEffect(() => {
    const base = getAgentReplBaseUrl();
    const ac = new AbortController();
    const poll = async () => {
      try {
        const res = await fetch(`${base}/message`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ target: "mod_example", type: "GETOVERLAYOPEN", reply: true }),
          signal: ac.signal,
        }).then((r) => r.json());
        if (res?.ok && typeof res.result === "boolean") setOpen(res.result);
      } catch {
        // control plane unavailable
      }
    };
    void poll();
    const id = setInterval(() => void poll(), 500);
    return () => {
      ac.abort();
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    if (!open || placed.current) return;
    const node = groupRef.current;
    if (!node) return;
    const xr = (renderer as unknown as {
      xr?: { getCamera?: (cam: THREE.Camera) => THREE.Camera };
    }).xr;
    const head = Deno.args.includes("--desktop")
      ? camera
      : xr?.getCamera?.(camera as unknown as THREE.Camera) ?? camera;
    head.updateWorldMatrix(true, false);
    head.getWorldPosition(_headPos);
    head.getWorldQuaternion(_headQuat);
    placeInFrontOfGaze(_headPos, _headQuat, 1.0, -0.05, node.position, node.quaternion);
    node.updateMatrixWorld(true);
    placed.current = true;
  }, [open, camera, renderer]);

  const close = () => {
    setOpen(false);
    placed.current = false;
    void fetch(`${getAgentReplBaseUrl()}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: "mod_example",
        type: "SETOVERLAYOPEN",
        payload: false,
        reply: true,
      }),
    }).catch(() => {});
  };

  if (!open) return null;

  return (
    <group
      ref={groupRef}
      userData={{ modWindowOverlay: "example", blockGameInput: true }}
      {...({ pointerEventsOrder: 22 } as Record<string, unknown>)}
    >
      <GrabBox
        manipulationTargetRef={groupRef}
        manipulationOptions={{ triggerResize: { carryWithController: true } }}
        width={W_M}
        height={H_M}
        depth={DEPTH_M}
        shellRayPickable={false}
        onDismiss={close}
        grabFilter={(e) => e.pointerType !== "ray" && e.pointerType !== "poker"}
      >
        <SpinningDiamond x={-W_M / 2 + 0.02} y={H_M / 2 - 0.02} />
        <SpinningDiamond x={W_M / 2 - 0.02} y={H_M / 2 - 0.02} />
        <group
          userData={{ bridge: { kind: "skip" } }}
          {...({ pointerEventsType: { deny: "grab" } } as Record<string, unknown>)}
        >
          <Container
            pixelSize={PIXEL_SIZE}
            width={W}
            height={H}
            padding={24}
            gap={16}
            borderRadius={12}
            backgroundColor="#f5ede0"
            backgroundOpacity={1}
            borderWidth={2.5}
            borderColor="#c8963e"
            flexDirection="column"
            justifyContent="space-between"
          >
            <Container flexDirection="row" justifyContent="space-between" alignItems="center">
              <Text color="#26162d" fontSize={22}>Example Floating Window</Text>
              <Container
                paddingX={12}
                paddingY={6}
                borderRadius={6}
                backgroundColor="#9e2a3b"
                backgroundOpacity={1}
                onClick={close}
              >
                <Text color="#fdf8ee" fontSize={14}>CLOSE</Text>
              </Container>
            </Container>
            <Text color="#6b5470" fontSize={15}>
              Custom theme, GrabBox, and 3D meshes - outside PetPlay Settings.
            </Text>
            <Container
              paddingX={16}
              paddingY={10}
              borderRadius={6}
              backgroundColor="#532366"
              backgroundOpacity={1}
              borderWidth={1.5}
              borderColor="#c8963e"
              alignItems="center"
              onClick={() => setClicks((c) => c + 1)}
            >
              <Text color="#fdf8ee" fontSize={16}>
                {clicks === 0 ? "CLICK ME" : `CLICKED ${clicks}x`}
              </Text>
            </Container>
          </Container>
        </group>
        <mesh
          position={[0, 0, -DEPTH_M / 2 + GRABBOX_CHROME_THICKNESS]}
          renderOrder={-100}
          {...({ pointerEvents: "none" } as Record<string, unknown>)}
        >
          <planeGeometry args={[W_M, H_M]} />
          <meshBasicMaterial depthTest depthWrite colorWrite={false} side={THREE.DoubleSide} />
        </mesh>
      </GrabBox>
    </group>
  );
}
