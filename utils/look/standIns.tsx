/**
 * Floating headsets and controllers, for pictures and films from outside: the test user's, so that
 * one sees who is looking and what holds the wrist menu, and those of other people in a film. Loaded
 * into `webxr` by `inScene.ts`.
 */
import React, { useMemo, useRef } from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber/webgpu";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { createRegistry } from "../../classes/mods/registry.ts";

export type DevicePose = {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
};
export type Person = {
  id: string;
  /** Of the parts that tell people apart. */
  color: string;
  /** Asked every frame; null is not there. */
  devices: Record<"head" | "left" | "right", () => DevicePose | null>;
};

export const people = createRegistry<Person>();
export const USER = "user";
export const USER_COLOR = "#a83a68";

let userShown = true;
export function showUser(shown: boolean): void {
  userShown = shown;
}

const SHELL = "#4b4857";
const DARK = "#17151d";
/** Never in the way of a laser or a hand. */
const UNTOUCHABLE = { pointerEvents: "none" } as Record<string, unknown>;

function Part({ at, color, turn, geometry }: {
  at: [number, number, number];
  color: string;
  turn?: [number, number, number];
  geometry: THREE.BufferGeometry;
}) {
  return (
    <mesh position={at} rotation={turn} geometry={geometry}>
      <meshStandardMaterial color={color} roughness={0.6} metalness={0} />
    </mesh>
  );
}

const once = <T,>(make: () => T) => {
  let value: T | undefined;
  return () => value ??= make();
};
const shapes = once(() => ({
  visor: new RoundedBoxGeometry(0.184, 0.1, 0.085, 6, 0.03),
  /** One-sided, so that nothing is in the way from inside. */
  plate: plate(0.158, 0.074, 0.022),
  lens: new THREE.CircleGeometry(0.0075, 24),
  strap: new THREE.TorusGeometry(0.086, 0.009, 10, 40, Math.PI),
  back: new RoundedBoxGeometry(0.11, 0.05, 0.026, 5, 0.012),
  handle: new THREE.CapsuleGeometry(0.0155, 0.075, 8, 24),
  face: new THREE.CylinderGeometry(0.0245, 0.0215, 0.022, 36),
  stick: new THREE.CylinderGeometry(0.0085, 0.006, 0.013, 24),
  button: new THREE.CylinderGeometry(0.0045, 0.0045, 0.004, 18),
  trigger: new RoundedBoxGeometry(0.017, 0.022, 0.02, 4, 0.007),
}));

/** A rectangle with round corners, facing away from the wearer. */
function plate(width: number, height: number, radius: number): THREE.BufferGeometry {
  const [x, y] = [width / 2, height / 2];
  const shape = new THREE.Shape();
  shape.moveTo(-x + radius, -y);
  shape.absarc(x - radius, -y + radius, radius, -Math.PI / 2, 0);
  shape.absarc(x - radius, y - radius, radius, 0, Math.PI / 2);
  shape.absarc(-x + radius, y - radius, radius, Math.PI / 2, Math.PI);
  shape.absarc(-x + radius, -y + radius, radius, Math.PI, Math.PI * 1.5);
  return new THREE.ShapeGeometry(shape, 10);
}

const AWAY: [number, number, number] = [0, Math.PI, 0];

/** The pose is between the eyes, so the visor goes around it. */
function Headset({ color }: { color: string }) {
  const { visor, plate, lens, strap, back } = shapes();
  return (
    <>
      <Part at={[0, 0, -0.03]} color={SHELL} geometry={visor} />
      <Part at={[0, 0, -0.0732]} color={DARK} turn={AWAY} geometry={plate} />
      {[-1, 1].map((side) => (
        <Part key={side} at={[side * 0.05, 0, -0.0738]} color={color} turn={AWAY} geometry={lens} />
      ))}
      <group position={[0, 0.004, 0.005]} scale={[1, 1, 1.75]}>
        <Part at={[0, 0, 0]} color={DARK} turn={[Math.PI / 2, 0, 0]} geometry={strap} />
      </group>
      <Part at={[0, 0.004, 0.158]} color={color} geometry={back} />
    </>
  );
}

/** Around the grip: the handle along the palm, the face with its stick on the thumb's side. */
function Controller({ color }: { color: string }) {
  const { handle, face, stick, button, trigger } = shapes();
  const tilt: [number, number, number] = [0.35, 0, 0];
  return (
    <>
      <Part at={[0, 0, 0.012]} color={SHELL} turn={[Math.PI / 2, 0, 0]} geometry={handle} />
      <Part at={[0, 0.006, -0.045]} color={DARK} turn={tilt} geometry={face} />
      <Part at={[0, 0.023, -0.05]} color={color} turn={tilt} geometry={stick} />
      {[-1, 1].map((side) => (
        <Part
          key={side}
          at={[side * 0.011, 0.0145, -0.03]}
          color={SHELL}
          turn={tilt}
          geometry={button}
        />
      ))}
      <Part at={[0, -0.012, -0.054]} color={color} geometry={trigger} />
    </>
  );
}

function Device({ pose, children }: { pose: () => DevicePose | null; children: React.ReactNode }) {
  const ref = useRef<THREE.Group>(null);
  useFrame(() => {
    const group = ref.current;
    if (!group) return;
    const now = pose();
    group.visible = now != null;
    if (!now) return;
    group.position.set(now.position.x, now.position.y, now.position.z);
    group.quaternion.set(now.quaternion.x, now.quaternion.y, now.quaternion.z, now.quaternion.w);
  });
  return <group ref={ref} {...UNTOUCHABLE}>{children}</group>;
}

let set: string | null = null;
const setListeners = new Set<() => void>();
/** Puts a floor under a film, which fades into `background`. */
export function showSet(background: string): void {
  set = background;
  for (const listener of setListeners) listener();
}
const subscribeSet = (listener: () => void) => {
  setListeners.add(listener);
  return () => void setListeners.delete(listener);
};

const FLOOR_RADIUS = 7;
const TILE = 0.5;
const LINE = 0.007;

/** Lines on the ground, in one mesh with a colour per corner. */
function floorLines(background: string): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const air = new THREE.Color(background);
  const line = air.clone().lerp(new THREE.Color("#ffffff"), 0.3);
  const at = new THREE.Color();
  const corner = (x: number, z: number) => {
    positions.push(x, 0, z);
    const near = Math.max(0, 1 - Math.hypot(x, z) / FLOOR_RADIUS);
    at.copy(air).lerp(line, near ** 1.5);
    colors.push(at.r, at.g, at.b);
  };
  const strip = (x0: number, z0: number, x1: number, z1: number) => {
    for (const [x, z] of [[x0, z0], [x0, z1], [x1, z1], [x0, z0], [x1, z1], [x1, z0]] as const) {
      corner(x, z);
    }
  };
  const count = Math.round(FLOOR_RADIUS / TILE);
  for (let i = -count; i <= count; i++) {
    for (let j = -count; j < count; j++) {
      const [a, b, c] = [i * TILE, j * TILE, (j + 1) * TILE];
      strip(a - LINE / 2, b, a + LINE / 2, c);
      strip(b, a - LINE / 2, c, a + LINE / 2);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function FilmSet() {
  const background = React.useSyncExternalStore(subscribeSet, () => set);
  const lines = useMemo(() => background ? floorLines(background) : null, [background]);
  if (!lines) return null;
  return (
    <mesh geometry={lines} {...UNTOUCHABLE}>
      <meshBasicMaterial vertexColors side={THREE.DoubleSide} />
    </mesh>
  );
}

/** `userData.lookStandIn` keeps them out of what a picture is framed around. */
export function StandIns() {
  return (
    <group userData={{ lookStandIn: true }}>
      <FilmSet />
      {people.use().map(({ id, color, devices }) => {
        const pose = (name: keyof Person["devices"]) => () =>
          id === USER && !userShown ? null : devices[name]();
        return (
          <React.Fragment key={id}>
            <Device pose={pose("head")}>
              <Headset color={color} />
            </Device>
            <Device pose={pose("left")}>
              <Controller color={color} />
            </Device>
            <Device pose={pose("right")}>
              <Controller color={color} />
            </Device>
          </React.Fragment>
        );
      })}
    </group>
  );
}
