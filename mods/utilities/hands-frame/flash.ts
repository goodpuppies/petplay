/**
 * What is seen from the trigger until the picture's window is there: the frame flashes, turns into a
 * dark sheet with the window's shape, and fades away over the window. Pure: no scene.
 */
import * as THREE from "three";
import { type PicturePlace, WINDOW_DEPTH, windowLayout } from "./frame.ts";

export type Rectangle = {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  width: number;
  height: number;
  /** Of the corners. */
  radius: number;
};

/** The window that will have the picture, as seen from the eye, but just in front of it. */
export function windowRectangle(place: PicturePlace): Rectangle {
  const { pixelSize, width, height, lower, radius } = windowLayout(place, 0);
  const quaternion = new THREE.Quaternion(...place.quaternion);
  const middle = new THREE.Vector3(...place.position);
  const eye = new THREE.Vector3(0, 0, place.distance).applyQuaternion(quaternion).add(middle);
  const nearer = 1 - (WINDOW_DEPTH / 2 + 0.001) / place.distance;
  const position = new THREE.Vector3(0, lower, 0).applyQuaternion(quaternion).add(middle);
  return {
    position: position.sub(eye).multiplyScalar(nearer).add(eye),
    quaternion,
    width: width * pixelSize * nearer,
    height: height * pixelSize * nearer,
    radius: radius * pixelSize * nearer,
  };
}

const FLASH_MS = 260;
const MOVE_MS = 450;
/** The window gets this long to draw its picture behind the sheet. */
const HOLD_MS = 150;
const FADE_MS = 350;
/** The lines swell this often while the picture is on its way. */
const PULSE_MS = 900;

const clamp = (t: number) => Math.min(1, Math.max(0, t));
const ease = (t: number) => (1 - Math.cos(clamp(t) * Math.PI)) / 2;

export type Look = {
  /** The white over the frame, 0 to 1. */
  flash: number;
  /** The dark sheet, 0 to 1. */
  sheet: number;
  /** The lines around it, 0 to 1. */
  lines: number;
  /** Their colour, from their own (0) to white (1). */
  white: number;
  /** From the frame (0) to the window's place and shape (1). */
  moved: number;
};

/** The shot that is seen now. Times are `performance.now()`. */
export type PendingShot = {
  at: number;
  /** The shot's own `at`, which its window knows. */
  taken: number;
  from: Rectangle;
  to: Rectangle;
  /** When its window opened, or it turned out that there is none. */
  endedAt?: number;
};

const fadeFrom = ({ at, endedAt }: PendingShot) =>
  endedAt === undefined ? Infinity : Math.max(endedAt, at + MOVE_MS) + HOLD_MS;

/** The white over the frame, from 1 to 0, this long after the trigger. */
export const flashAfter = (ms: number): number => (1 - clamp(ms / FLASH_MS)) ** 2;

export function lookAt(shot: PendingShot, now: number): Look {
  const ms = now - shot.at;
  const flash = flashAfter(ms);
  const moved = ease(ms / MOVE_MS);
  const pulse = (1 - Math.cos(Math.max(0, ms - MOVE_MS) / PULSE_MS * 2 * Math.PI)) / 2;
  const left = 1 - ease((now - fadeFrom(shot)) / FADE_MS);
  return { flash, sheet: moved * left, lines: left, white: Math.max(flash, pulse * 0.6), moved };
}

export function between(from: Rectangle, to: Rectangle, t: number, out: Rectangle): Rectangle {
  out.position.lerpVectors(from.position, to.position, t);
  out.quaternion.slerpQuaternions(from.quaternion, to.quaternion, t);
  for (const key of ["width", "height", "radius"] as const) {
    out[key] = from[key] + (to[key] - from[key]) * t;
  }
  return out;
}

/** Longer than any picture takes: then whoever took it is gone. */
const GIVEN_UP_MS = 30_000;
let pending: PendingShot | null = null;

export function beginShot(shot: PendingShot): void {
  pending = shot;
}
export function pendingShot(now: number): PendingShot | null {
  if (pending && (now - pending.at > GIVEN_UP_MS || now > fadeFrom(pending) + FADE_MS)) {
    pending = null;
  }
  return pending;
}
/** The window of the shot taken then is open, or there will be none: its sheet fades away. */
export function endShot(taken: number, now: number): void {
  if (pending?.taken === taken) pending.endedAt ??= now;
}
/** Nothing covers the window of the shot taken then any more. */
export function sheetIsGone(taken: number, now: number): boolean {
  return pendingShot(now)?.taken !== taken;
}
/** The sheet of the shot taken then hides what is behind it, or is gone. */
export function sheetIsUp(taken: number, now: number): boolean {
  return pending?.taken !== taken || now >= pending.at + MOVE_MS;
}

const CORNER_STEPS = 8;
/** Points around a rectangle with round corners, anticlockwise. */
export const AROUND = 4 * (CORNER_STEPS + 1);

/** Writes x and y of the points around it to `out`, a point each three numbers, from point `first`. */
export function writeAround(
  out: { [index: number]: number },
  first: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  for (let i = 0; i < AROUND; i++) {
    const corner = Math.floor(i / (CORNER_STEPS + 1));
    const angle = (corner + (i % (CORNER_STEPS + 1)) / CORNER_STEPS) * Math.PI / 2;
    const right = corner === 0 || corner === 3 ? 1 : -1, top = corner < 2 ? 1 : -1;
    out[(first + i) * 3] = right * (width / 2 - r) + Math.cos(angle) * r;
    out[(first + i) * 3 + 1] = top * (height / 2 - r) + Math.sin(angle) * r;
  }
}
