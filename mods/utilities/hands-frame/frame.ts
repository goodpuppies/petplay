/** The gesture and the geometry of the frame between two hands. */
import * as THREE from "three";

/** `modMessages.ts` channel: the wrist tile was pressed. */
export const CHANNEL = "hands-frame";

/**
 * How near each other the controllers are when both grips are pressed (`controllersApart`), in
 * metres: they touch, which with Index measured up to about 6 cm, by how they are held. Hands
 * further apart are about to resize a window.
 */
const START_DISTANCE = 0.065;
/** The touching hands may still be coming into view this long after both grips are pressed. */
const START_MS = 1000;
/**
 * A hand that holds something this long was already using it: no gesture then. Less is the laser
 * catching a window with the gesture's own grip.
 */
const CARRY_MS = 250;
/** Grips that slip for less than this were not let go. */
const SLIP_MS = 120;

/**
 * Hands this near each other, in metres, may be about to make a frame: the game must not see their
 * grips, or it grabs what is behind. A little further than a frame needs, to be in time, and further
 * still before the game gets them back.
 */
const NEAR = { start: 0.085, end: 0.11 };

/**
 * Whether the game gets no input because the hands are about to make a frame. Not while they use
 * something (`idle`) as they come together: that would go on in the game. The sticks still walk: the
 * game gets them back while one is pushed (`walking`).
 */
export const aboutToFrame = (
  was: boolean,
  { distance, inView, idle, walking }: {
    distance: number;
    inView: boolean;
    idle: boolean;
    walking: boolean;
  },
): boolean => inView && !walking && (was ? distance < NEAR.end : idle && distance < NEAR.start);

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
  /** The frame is large enough for a picture (`readiness`); else the right trigger does nothing. */
  ready: boolean;
};

export class FrameGesture {
  /** `grips`: made with both, and there while either is held. `tile`: turned on from the wrist. */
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

  /** Once per frame. Whether to take the picture now; the frame is gone after that, unless `stays`. */
  step(
    now: number,
    { left, right, distance, inView, ready }: HandsInput,
    stays = false,
  ): boolean {
    const grips = left.grip && right.grip;
    const anyGrip = left.grip || right.grip;
    const pulled = right.trigger && !this.triggerWas;
    const gripsPressed = grips && !this.gripsWere;
    const gripPressed = anyGrip && !this.anyGripWas;
    this.gripsWere = grips;
    this.anyGripWas = anyGrip;
    this.triggerWas = right.trigger;
    if (anyGrip) this.heldAt = now;

    if (this.mode === "off") {
      const since = this.holdingSince;
      since.left = left.holding ? Math.min(since.left, now) : Infinity;
      since.right = right.holding ? Math.min(since.right, now) : Infinity;
      if (gripsPressed) this.pressedAt = now;
      // For good: hands that come together later are shrinking a window.
      if (!grips || distance >= START_DISTANCE) this.pressedAt = null;
      if (this.pressedAt === null || now - this.pressedAt > START_MS) return false;
      // A trigger that is down is dragging or clicking something.
      if (!inView || left.trigger || right.trigger) return false;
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
    if (!stays) this.mode = "off";
    return true;
  }
}

/** A frame that is turned less than this snaps to level. */
const SNAP = 4 * Math.PI / 180;

const QUARTER = Math.PI / 2;

/**
 * While the left trigger is held, the frame keeps its shape and turns with the hands. A wide frame on
 * its side is a tall one: the turn is told from the nearest side, so that pictures are never sideways
 * or upside down.
 */
export class FrameTurn {
  /** To the left, in radians, at most an eighth of a circle. */
  turn = 0;
  turning = false;
  private raw = 0;
  private from = 0;
  private triggerWas = false;

  /** Once per frame, with the angle between the hands (`diagonalBetween`). */
  step(on: boolean, trigger: boolean, diagonal: number | null, snap: boolean): void {
    const pressed = trigger && !this.triggerWas;
    this.triggerWas = trigger;
    if (!on) {
      this.turn = this.raw = 0;
      this.turning = false;
      return;
    }
    if (diagonal === null) return;
    if (pressed) this.raw = this.turn;
    this.turning = trigger && (this.turning || pressed);
    if (this.turning && !pressed) {
      const by = diagonal - this.from;
      this.raw += Math.atan2(Math.sin(by), Math.cos(by));
      const turn = this.raw - Math.round(this.raw / QUARTER) * QUARTER;
      this.turn = snap && Math.abs(turn) < SNAP ? 0 : turn;
    }
    this.from = diagonal;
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
  /** From the eyes to the middle of the frame, level unless the frame was turned. */
  quaternion: THREE.Quaternion;
  /** Half the width and height of the frame, a metre away. */
  halfWidth: number;
  halfHeight: number;
};

/** No flatter than this, a metre away: hands at one height still show a frame. */
const MIN_HALF = 0.02;

/** Looking up or down more steeply than from one to the other, up comes to be the head's own. */
const STEEP = [0.85, 0.97] as const;

/** Where the eyes look between two corners, level, and where the first is in that view. */
function levelBetween(head: THREE.Matrix4, cornerA: THREE.Vector3, cornerB: THREE.Vector3) {
  const eye = new THREE.Vector3().setFromMatrixPosition(head);
  const forward = new THREE.Vector3().setFromMatrixColumn(head, 2).negate().normalize();
  const up = new THREE.Vector3().setFromMatrixColumn(head, 1).normalize();
  const a = cornerA.clone().sub(eye).normalize();
  const b = cornerB.clone().sub(eye).normalize();
  if (a.dot(forward) < 0.2 || b.dot(forward) < 0.2) return null;
  const middle = a.clone().add(b).normalize();
  const steep = THREE.MathUtils.smoothstep(Math.abs(middle.y), ...STEEP);
  up.lerp(new THREE.Vector3(0, 1, 0), 1 - steep);
  const look = new THREE.Matrix4().lookAt(new THREE.Vector3(), middle, up);
  const quaternion = new THREE.Quaternion().setFromRotationMatrix(look);
  a.applyQuaternion(quaternion.clone().invert());
  return { quaternion, corner: a };
}

/** The angle from one corner to the other as the eyes see them, from level, in radians. */
export function diagonalBetween(
  head: THREE.Matrix4,
  cornerA: THREE.Vector3,
  cornerB: THREE.Vector3,
): number | null {
  const level = levelBetween(head, cornerA, cornerB);
  return level && Math.atan2(level.corner.y, level.corner.x);
}

const AHEAD = new THREE.Vector3(0, 0, 1);
/** `quaternion` turned to the left around where it looks, in radians. */
export const turnedView = (quaternion: THREE.Quaternion, turn: number): THREE.Quaternion =>
  quaternion.clone().multiply(new THREE.Quaternion().setFromAxisAngle(AHEAD, turn));

/** What the eyes see between two corners; null when those are not in front of them. */
export function viewBetween(
  head: THREE.Matrix4,
  cornerA: THREE.Vector3,
  cornerB: THREE.Vector3,
  turn = 0,
): HandsView | null {
  const level = levelBetween(head, cornerA, cornerB);
  if (!level) return null;
  const quaternion = turnedView(level.quaternion, turn);
  const a = level.corner.applyAxisAngle(AHEAD, -turn);
  const halfWidth = Math.max(MIN_HALF, Math.abs(a.x / a.z));
  const halfHeight = Math.max(MIN_HALF, Math.abs(a.y / a.z));
  return { quaternion, halfWidth, halfHeight };
}

/** What a picture has of what is in the frame: its middle, larger. */
export const zoomed = (
  { quaternion, halfWidth, halfHeight }: HandsView,
  zoom: number,
): HandsView => ({ quaternion, halfWidth: halfWidth / zoom, halfHeight: halfHeight / zoom });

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

/** `modMessages.ts` channel: VRChat's camera is done with the shot of this `at`, and does not fly. */
export const CAMERA_CHANNEL = "hands-frame-camera";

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

/** Of each picture in a series, a metre away. */
const SERIES_BOX = { width: 0.5, height: 0.34 };
/** Between the windows of a series, a metre away. */
const SERIES_GAP = 0.024;
/** A series has this many beside each other, unless that makes more rows than `SERIES_ROWS`. */
const SERIES_COLUMNS = 3, SERIES_ROWS = 2;
/** The middle of a series is not further up or down than this, in radians. */
const SERIES_PITCH = 0.35;

/**
 * Where the pictures that were taken with one frame are shown: beside each other around the eyes, in
 * the middle of where those looked, the first at the top left. A single one stays where it was taken.
 */
export function seriesPlaces(
  pictures: readonly PicturePlace[],
  eye: THREE.Vector3,
  looking: THREE.Quaternion,
): PicturePlace[] {
  if (pictures.length < 2) return [...pictures];
  const across = Math.max(
    Math.min(SERIES_COLUMNS, pictures.length),
    Math.ceil(pictures.length / SERIES_ROWS),
  );
  // More of them are smaller, and take as much of the view.
  const scale = Math.min(1, SERIES_COLUMNS / across);
  const distance = Math.max(...pictures.map((picture) => picture.distance));
  const sizes = pictures.map(({ width, height }) => {
    const fit = Math.min(SERIES_BOX.width / width, SERIES_BOX.height / height);
    return { width: width * fit, height: height * fit };
  });
  const tallest = Math.max(...sizes.map(({ height }) => height));
  const { width, height } = windowLayout(
    { position: [0, 0, 0], quaternion: [0, 0, 0, 1], distance: 1, ...SERIES_BOX, height: tallest },
    0,
  );
  const column = (width / PIXELS_PER_METRE + SERIES_GAP) * scale;
  const row = (height / PIXELS_PER_METRE + SERIES_GAP) * scale;
  const rows = Math.ceil(pictures.length / across);
  const view = new THREE.Euler().setFromQuaternion(looking, "YXZ");
  const middle = Math.min(SERIES_PITCH, Math.max(-SERIES_PITCH, view.x));
  return sizes.map((size, i) => {
    const at = Math.floor(i / across);
    const inRow = Math.min(across, pictures.length - at * across);
    const pitch = middle + ((rows - 1) / 2 - at) * row;
    // Rows above or below the eyes are shorter circles around them, shortest at their far edge.
    const edge = Math.abs(pitch) + row / 2;
    const yaw = view.y - (i % across - (inRow - 1) / 2) * column / Math.cos(edge);
    const quaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, 0, "YXZ"));
    // The buttons of a row are at one height.
    const lower = (size.height - tallest) / 2 * scale * distance;
    return {
      position: new THREE.Vector3(0, lower, -distance).applyQuaternion(quaternion).add(eye)
        .toArray(),
      quaternion: quaternion.toArray() as [number, number, number, number],
      // What sets the size of the window's text and buttons.
      distance: distance * scale,
      width: size.width * scale * distance,
      height: size.height * scale * distance,
    };
  });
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
  // The exposure and the buttons have a row each.
  const height = PADDING * 2 + pictureHeight + (codes + 2) * (GAP + ROW);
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
