/** What is seen from the trigger until the picture's window is there. Pure: no scene, no clock. */
import * as THREE from "three";
import type { PicturePlace } from "./frame.ts";

export type Rectangle = {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  width: number;
  height: number;
};

export function placeRectangle({ position, quaternion, width, height }: PicturePlace): Rectangle {
  return {
    position: new THREE.Vector3(...position),
    quaternion: new THREE.Quaternion(...quaternion),
    width,
    height,
  };
}

const FLASH_MS = 260;
const MOVE_MS = 380;
/** How long the picture takes to come up in its window. */
export const APPEAR_MS = 320;
/** The lines swell this often while the picture is on its way. */
const PULSE_MS = 900;

const easeOut = (t: number) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;

export type Look = {
  /** The white over the frame, 0 to 1. */
  flash: number;
  /** The dark sheet the picture comes up on, 0 to 1. */
  sheet: number;
  /** The lines, from their colour (0) to white (1). */
  lines: number;
  /** From the frame (0) to the window's place (1). */
  moved: number;
};

/** The look `ms` after the trigger. */
export function lookAt(ms: number): Look {
  const flash = (1 - Math.min(1, Math.max(0, ms / FLASH_MS))) ** 2;
  const moved = easeOut(ms / MOVE_MS);
  const waited = Math.max(0, ms - MOVE_MS);
  const pulse = (1 - Math.cos(waited / PULSE_MS * 2 * Math.PI)) / 2;
  return { flash, sheet: moved, lines: Math.max(flash, pulse * 0.6), moved };
}

/** How much of the picture is there `ms` after its window opened. */
export const appeared = (ms: number) => easeOut(ms / APPEAR_MS);

export function between(from: Rectangle, to: Rectangle, t: number, out: Rectangle): Rectangle {
  out.position.lerpVectors(from.position, to.position, t);
  out.quaternion.slerpQuaternions(from.quaternion, to.quaternion, t);
  out.width = from.width + (to.width - from.width) * t;
  out.height = from.height + (to.height - from.height) * t;
  return out;
}

/** The shot whose picture is on its way; its window ends it. */
export type PendingShot = {
  /** `performance.now()` at the trigger. */
  at: number;
  /** The shot's own `at`, which its window knows. */
  taken: number;
  from: Rectangle;
  to: Rectangle;
};
let pending: PendingShot | null = null;
/** Longer than any picture takes: then whoever took it is gone. */
const GIVEN_UP_MS = 30_000;
export function pendingShot(now = performance.now()): PendingShot | null {
  if (pending && now - pending.at > GIVEN_UP_MS) pending = null;
  return pending;
}
export function beginShot(shot: PendingShot): void {
  pending = shot;
}
/** Ends the shot taken then, unless a later one has begun. */
export function endShot(taken: number): void {
  if (pending?.taken === taken) pending = null;
}
