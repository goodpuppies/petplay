/**
 * A floating headset and controllers where the test user's are, so that pictures from outside show
 * who is looking and what holds the wrist menu. Loaded into `webxr` by `inScene.ts`.
 */
import React, { useRef } from "react";
import type * as THREE from "three";
import { useFrame } from "@react-three/fiber/webgpu";

export type DevicePose = {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
};
export type Devices = Record<"head" | "left" | "right", () => DevicePose | null>;

const SHELL = "#5f5b6b";
const DARK = "#1c1a22";
const ACCENT = "#a83a68";
/** Global, because `inScene.ts` can be loaded more than once. */
const HIDDEN_KEY = "__petplayLookHidden";

export function showStandIns(shown: boolean): void {
  (globalThis as Record<string, unknown>)[HIDDEN_KEY] = !shown;
}

/** Never in the way of a laser or a hand. */
const UNTOUCHABLE = { pointerEvents: "none" } as Record<string, unknown>;

function Part(props: {
  at: [number, number, number];
  color: string;
  turn?: [number, number, number];
  children: React.ReactNode;
}) {
  return (
    <mesh position={props.at} rotation={props.turn}>
      {props.children}
      <meshStandardMaterial color={props.color} roughness={0.6} metalness={0} />
    </mesh>
  );
}

/**
 * The pose is between the eyes, so the visor goes around it, and its front plate can only be seen
 * from the front: from inside, nothing is in the way.
 */
function Headset() {
  return (
    <>
      <Part at={[0, 0, -0.025]} color={SHELL}>
        <boxGeometry args={[0.18, 0.095, 0.08]} />
      </Part>
      <Part at={[0, 0, -0.0655]} color={DARK} turn={[0, Math.PI, 0]}>
        <planeGeometry args={[0.165, 0.08]} />
      </Part>
      {[-1, 1].map((side) => (
        <Part key={side} at={[side * 0.086, 0.005, 0.07]} color={DARK}>
          <boxGeometry args={[0.008, 0.028, 0.16]} />
        </Part>
      ))}
      <Part at={[0, 0.005, 0.15]} color={SHELL}>
        <boxGeometry args={[0.13, 0.05, 0.025]} />
      </Part>
    </>
  );
}

/** Around the grip: the handle along the palm, the face with its stick on the thumb's side. */
function Controller() {
  return (
    <>
      <Part at={[0, 0, 0.015]} color={SHELL} turn={[Math.PI / 2, 0, 0]}>
        <capsuleGeometry args={[0.015, 0.08, 6, 16]} />
      </Part>
      <Part at={[0, 0.006, -0.045]} color={SHELL} turn={[0.35, 0, 0]}>
        <cylinderGeometry args={[0.024, 0.02, 0.026, 24]} />
      </Part>
      <Part at={[0, 0.026, -0.05]} color={DARK} turn={[0.35, 0, 0]}>
        <cylinderGeometry args={[0.008, 0.006, 0.014, 16]} />
      </Part>
      <Part at={[0, -0.012, -0.052]} color={ACCENT}>
        <boxGeometry args={[0.014, 0.018, 0.016]} />
      </Part>
    </>
  );
}

function Device({ pose, children }: { pose: () => DevicePose | null; children: React.ReactNode }) {
  const ref = useRef<THREE.Group>(null);
  useFrame(() => {
    const group = ref.current;
    if (!group) return;
    const now = (globalThis as Record<string, unknown>)[HIDDEN_KEY] ? null : pose();
    group.visible = now != null;
    if (!now) return;
    group.position.set(now.position.x, now.position.y, now.position.z);
    group.quaternion.set(now.quaternion.x, now.quaternion.y, now.quaternion.z, now.quaternion.w);
  });
  return <group ref={ref} {...UNTOUCHABLE}>{children}</group>;
}

/** `userData.lookStandIn` keeps them out of what a picture is framed around. */
export function standIns(devices: Devices): React.ComponentType {
  return () => (
    <group userData={{ lookStandIn: true }}>
      <Device pose={devices.head}>
        <Headset />
      </Device>
      <Device pose={devices.left}>
        <Controller />
      </Device>
      <Device pose={devices.right}>
        <Controller />
      </Device>
    </group>
  );
}
