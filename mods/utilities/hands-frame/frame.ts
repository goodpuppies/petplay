/** The gesture and the geometry of the frame between two hands. */
import * as THREE from "three";

/** `modMessages.ts` channel: the wrist tile was pressed. */
export const CHANNEL = "hands-frame";

/**
 * How near each other the controllers are when both grips are pressed (`controllersApart`), in
 * metres: they touch. Hands further apart are about to resize a window.
 */
const START_DISTANCE = 0.09;
/** The touching hands may still be coming into view this long after both grips are pressed. */
const START_MS = 1000;
/**
 * A hand that holds something this long was already using it: no gesture then. Less is the laser
 * catching a window with the gesture's own grip.
 */
const CARRY_MS = 250;
/** A grip that slips for less than this was not let go. */
const SLIP_MS = 120;

export type HandInput = {
  trigger: boolean;
  grip: boolean;
  /** It holds something of PetPlay's, or its grip goes to Settings or the wrist menu. */
  holding: boolean;
};
export type HandsInput = {
  left: HandInput;
  right: HandInput;
  /** Between the controllers (`controllersApart`), in metres. */
  distance: number;
  /** Both hands are in front of the eyes. */
  inView: boolean;
  /** The frame is large enough for a picture (`readiness`); else the triggers do nothing. */
  ready: boolean;
};

export class FrameGesture {
  /** `grips`: while both are held. `tile`: turned on from the wrist. */
  mode: "off" | "grips" | "tile" = "off";
  /** When both grips were pressed; null once they made a frame, or are not held. */
  private pressedAt: number | null = null;
  private heldAt = 0;
  private holdingSince = { left: Infinity, right: Infinity };
  private gripsWere = false;
  private anyGripWas = false;
  private triggerWas = false;

  toggle(): void {
    this.mode = this.mode === "off" ? "tile" : "off";
    this.pressedAt = null;
  }

  /** Once per frame. Whether to take the picture now; the frame is gone after that. */
  step(now: number, { left, right, distance, inView, ready }: HandsInput): boolean {
    const grips = left.grip && right.grip;
    const anyGrip = left.grip || right.grip;
    const trigger = left.trigger || right.trigger;
    const pulled = trigger && !this.triggerWas;
    const gripsPressed = grips && !this.gripsWere;
    const gripPressed = anyGrip && !this.anyGripWas;
    this.gripsWere = grips;
    this.anyGripWas = anyGrip;
    this.triggerWas = trigger;
    if (grips) this.heldAt = now;

    if (this.mode === "off") {
      const since = this.holdingSince;
      since.left = left.holding ? Math.min(since.left, now) : Infinity;
      since.right = right.holding ? Math.min(since.right, now) : Infinity;
      if (gripsPressed) this.pressedAt = now;
      // For good: hands that come together later are shrinking a window.
      if (!grips || distance >= START_DISTANCE) this.pressedAt = null;
      if (this.pressedAt === null || now - this.pressedAt > START_MS) return false;
      // A trigger that is down is dragging or clicking something.
      if (!inView || trigger) return false;
      // Hands that came together with something in them are resizing it.
      const carrying = now - Math.min(since.left, since.right) >= CARRY_MS;
      if (carrying || ((left.holding || right.holding) && !gripsPressed)) return false;
      this.pressedAt = null;
      this.mode = "grips";
      return false;
    }
    if (this.mode === "grips" ? now - this.heldAt > SLIP_MS : gripPressed) {
      this.mode = "off";
      return false;
    }
    if (!pulled || !ready) return false;
    this.mode = "off";
    return true;
  }
}

/** Where a controller's handle ends, ahead of the hand's middle and behind it, in metres. */
const HANDLE = [-0.08, 0.03] as const;
const STEPS = 11;

/** Between the handles of two controllers, wherever along them that is least, in metres. */
export function controllersApart(left: THREE.Matrix4, right: THREE.Matrix4): number {
  const [front, back] = HANDLE;
  handle.start.set(0, 0, front).applyMatrix4(left);
  handle.end.set(0, 0, back).applyMatrix4(left);
  let least = Infinity;
  for (let i = 0; i < STEPS; i++) {
    point.set(0, 0, front + (back - front) * i / (STEPS - 1)).applyMatrix4(right);
    least = Math.min(least, handle.closestPointToPoint(point, true, nearest).distanceTo(point));
  }
  return least;
}
const handle = new THREE.Line3();
const point = new THREE.Vector3();
const nearest = new THREE.Vector3();

export type HandsView = {
  /** From the eyes to the middle of the frame, upright as the head is. */
  quaternion: THREE.Quaternion;
  /** Half the width and height of the frame, a metre away. */
  halfWidth: number;
  halfHeight: number;
};

/** No flatter than this, a metre away: hands at one height still show a frame. */
const MIN_HALF = 0.02;

/** What the eyes see between two corners; null when those are not in front of them. */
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
  const halfWidth = Math.max(MIN_HALF, Math.abs(a.x / a.z));
  const halfHeight = Math.max(MIN_HALF, Math.abs(a.y / a.z));
  return { quaternion, halfWidth, halfHeight };
}

/**
 * A frame has to be this large for a picture, a metre away: 7.5 by 2 cm where hands usually are.
 * Controllers that touch each other make one of about 10 cm, so mostly it is one that is too flat.
 */
const LEAST_LONG = 0.2, LEAST_SHORT = 0.06;

/** From 0, much too small, to 1: a picture can be taken. */
export function readiness(view: HandsView | null): number {
  if (!view) return 0;
  const long = 2 * Math.max(view.halfWidth, view.halfHeight);
  const short = 2 * Math.min(view.halfWidth, view.halfHeight);
  const size = Math.min(long / LEAST_LONG, short / LEAST_SHORT);
  return Math.min(1, Math.max(0, (size - 0.75) / 0.25));
}

/** Pixels per metre a metre away: finer than headsets show, so that small text stays readable. */
const DENSITY = 3000;
const MAX_SIDE = 3000;

export function pictureSize(
  { halfWidth, halfHeight }: HandsView,
): { width: number; height: number } {
  const longest = 2 * Math.max(halfWidth, halfHeight);
  const density = Math.min(DENSITY, MAX_SIDE / longest);
  return {
    width: Math.max(1, Math.round(2 * halfWidth * density)),
    height: Math.max(1, Math.round(2 * halfHeight * density)),
  };
}

/** `modMessages.ts` channel: pictures to show, and the codes in them. */
export const PICTURES_CHANNEL = "hands-frame-pictures";

/** Where a picture is shown, in metres: `position` is its middle. */
export type PicturePlace = {
  position: readonly [number, number, number];
  quaternion: readonly [number, number, number, number];
  distance: number;
  width: number;
  height: number;
};

/** Not nearer than this, where both eyes see it well. */
const NEAREST = 0.6;
/** A metre away. */
const LARGEST = { width: 0.9, height: 0.6 };
const SMALLEST = 0.25;

/** What was in the frame, where it was, and as large as it looked, within what is handy. */
export function picturePlace(
  eye: THREE.Vector3,
  view: HandsView,
  handsDistance: number,
): PicturePlace {
  const distance = Math.max(NEAREST, handsDistance);
  const width = 2 * view.halfWidth, height = 2 * view.halfHeight;
  const fit = Math.min(LARGEST.width / width, LARGEST.height / height);
  const scale = distance * Math.min(fit, Math.max(1, SMALLEST / Math.max(width, height)));
  const ahead = new THREE.Vector3(0, 0, -distance).applyQuaternion(view.quaternion).add(eye);
  return {
    position: ahead.toArray(),
    quaternion: view.quaternion.toArray() as [number, number, number, number],
    distance,
    width: width * scale,
    height: height * scale,
  };
}

export const PIXELS_PER_METRE = 1000;
const PADDING = 14, GAP = 12, ROW = 52;
/** Of its corners, in UI pixels. */
export const WINDOW_RADIUS = 28;
/** Of a picture's window, in metres. */
export const WINDOW_DEPTH = 0.02;
/** The buttons need this much. */
const LEAST_INNER = 500;

/** A picture's window in UI pixels, which are as large to the eye at any distance. */
export function windowLayout(place: PicturePlace, codes: number) {
  const pixelSize = place.distance / PIXELS_PER_METRE;
  const pictureWidth = Math.round(place.width / pixelSize);
  const pictureHeight = Math.round(place.height / pixelSize);
  const inner = Math.max(LEAST_INNER, pictureWidth);
  const height = PADDING * 2 + pictureHeight + (codes + 1) * (GAP + ROW);
  return {
    pixelSize,
    pictureWidth,
    pictureHeight,
    inner,
    padding: PADDING,
    gap: GAP,
    row: ROW,
    radius: WINDOW_RADIUS,
    width: inner + PADDING * 2,
    height,
    /** From the picture's middle up to the window's, in metres: negative. */
    lower: (PADDING + pictureHeight / 2 - height / 2) * pixelSize,
  };
}
