/** The gesture and the geometry of the frame between two hands. */
import * as THREE from "three";

/** `modMessages.ts` channel: the wrist tile was pressed. */
export const CHANNEL = "hands-frame";

/** How near the hands have to be when the grips are pressed, in metres. */
const START_DISTANCE = 0.25;
/** A grab of a window begins in this time, and then it is no gesture. */
const START_MS = 100;

export type HandsInput = {
  left: { trigger: boolean; grip: boolean };
  right: { trigger: boolean; grip: boolean };
  /** Between the hands, in metres. */
  distance: number;
  /** Both hands are in front of the eyes. */
  inView: boolean;
  /** A hand holds something of PetPlay's. */
  grabbing: boolean;
};

export class FrameGesture {
  /** `grips`: while both are held. `tile`: turned on from the wrist. */
  mode: "off" | "grips" | "tile" = "off";
  private pressedAt: number | null = null;
  private gripsWere = false;
  private anyGripWas = false;
  private triggerWas = false;

  toggle(): void {
    this.mode = this.mode === "off" ? "tile" : "off";
    this.pressedAt = null;
  }

  /** Once per frame. Whether to take the picture now; the frame is gone after that. */
  step(now: number, { left, right, distance, inView, grabbing }: HandsInput): boolean {
    const grips = left.grip && right.grip;
    const anyGrip = left.grip || right.grip;
    const trigger = left.trigger || right.trigger;
    const pulled = trigger && !this.triggerWas;
    const gripsPressed = grips && !this.gripsWere;
    const gripPressed = anyGrip && !this.anyGripWas;
    this.gripsWere = grips;
    this.anyGripWas = anyGrip;
    this.triggerWas = trigger;

    if (this.mode === "off") {
      if (gripsPressed && distance < START_DISTANCE && inView) this.pressedAt = now;
      if (!grips || grabbing) this.pressedAt = null;
      if (this.pressedAt === null || now - this.pressedAt < START_MS) return false;
      this.pressedAt = null;
      this.mode = "grips";
      return false;
    }
    if (this.mode === "grips" ? !grips : gripPressed) {
      this.mode = "off";
      return false;
    }
    if (!pulled) return false;
    this.mode = "off";
    return true;
  }
}

export type HandsView = {
  /** From the eyes to the middle of the frame, upright as the head is. */
  quaternion: THREE.Quaternion;
  /** Half the width and height of the frame, a metre away. */
  halfWidth: number;
  halfHeight: number;
};

/** Smaller than this, a metre away, is no picture. */
const MIN_HALF = 0.02;

/** What the eyes see between two corners; null when that is nothing, or not in front of them. */
export function viewBetween(
  head: THREE.Matrix4,
  cornerA: THREE.Vector3,
  cornerB: THREE.Vector3,
): HandsView | null {
  const eye = new THREE.Vector3().setFromMatrixPosition(head);
  const forward = new THREE.Vector3().setFromMatrixColumn(head, 2).negate().normalize();
  const up = new THREE.Vector3().setFromMatrixColumn(head, 1).normalize();
  const a = cornerA.clone().sub(eye).normalize();
  const b = cornerB.clone().sub(eye).normalize();
  if (a.dot(forward) < 0.2 || b.dot(forward) < 0.2) return null;
  const middle = a.clone().add(b);
  const look = new THREE.Matrix4().lookAt(new THREE.Vector3(), middle, up);
  const quaternion = new THREE.Quaternion().setFromRotationMatrix(look);
  a.applyQuaternion(quaternion.clone().invert());
  const halfWidth = Math.abs(a.x / a.z);
  const halfHeight = Math.abs(a.y / a.z);
  if (!(halfWidth >= MIN_HALF && halfHeight >= MIN_HALF)) return null;
  return { quaternion, halfWidth, halfHeight };
}

/** Pixels per metre a metre away: finer than headsets show, so that small text stays readable. */
const DENSITY = 3000;
const MAX_SIDE = 3000;

export function pictureSize({ halfWidth, halfHeight }: HandsView): { width: number; height: number } {
  const longest = 2 * Math.max(halfWidth, halfHeight);
  const density = Math.min(DENSITY, MAX_SIDE / longest);
  return {
    width: Math.max(1, Math.round(2 * halfWidth * density)),
    height: Math.max(1, Math.round(2 * halfHeight * density)),
  };
}
