import type { DisplayMouseSink } from "./displayInstance/mouse.ts";
import type { ExternalRayHit } from "./externalRayFocus.ts";

/** SteamVR's documented overlay-global action-set priority range starts here. */
export const OVERLAY_INPUT_PRIORITY = 0x01000000;
type Hand = "left" | "right";
type Vec3 = { x: number; y: number; z: number };
type InputObject = {
  parent: InputObject | null;
  userData: Record<string, unknown>;
  visible?: boolean;
};
type InputIntersection = {
  object: InputObject;
  uv?: { x: number; y: number };
  /** World hit point; pmndrs pointer-events intersections carry both. */
  point?: Vec3;
  pointerPosition?: Vec3;
  /** The hand is taken wherever it points, such as by a gesture. */
  anywhere?: boolean;
  /** The game gets the hand back at once after this, also while its controls are held. */
  loose?: boolean;
};
type InputPointer = {
  getEnabled(): boolean;
  getIntersection(): InputIntersection | undefined;
  getPointerCapture(): InputIntersection | undefined;
};

/**
 * Where a hand's laser meets PetPlay UI, for the invisible SteamVR focus overlay
 * (`classes/inputFocusOverlays.ts`), in PetPlay's world frame.
 */
export type FocusTarget = {
  point: [number, number, number];
  origin: [number, number, number];
};

/** The focus overlay is this far ahead of a hand that is taken wherever it points, in metres. */
const AHEAD = 0.3;

type Blocking = "pass" | "block" | "block-own-overlay";

/**
 * The nearest `userData.blockGameInput` decides. `steamVrInputOverlay` marks UI that already
 * has its own mouse-input SteamVR overlay (displays), which needs no focus overlay.
 */
function blockingOf(object: InputObject | undefined): Blocking {
  let decided: boolean | null = null;
  let ownOverlay = false;
  for (let node = object; node != null; node = node.parent ?? undefined) {
    if (node.visible === false) return "pass";
    if (node.userData.steamVrInputOverlay === true) ownOverlay = true;
    const flag = node.userData.blockGameInput;
    if (decided == null && typeof flag === "boolean") decided = flag;
  }
  if (!decided) return "pass";
  return ownOverlay ? "block-own-overlay" : "block";
}

/** Along the laser, whose direction is -Z of `aim`. */
function setTargetAhead(
  out: FocusTarget,
  origin: ArrayLike<number>,
  [x, y, z, w]: readonly number[],
): void {
  const forward = [-2 * (x * z + w * y), -2 * (y * z - w * x), 2 * (x * x + y * y) - 1];
  for (let i = 0; i < 3; i++) {
    out.origin[i] = origin[i]!;
    out.point[i] = origin[i]! + AHEAD * forward[i]!;
  }
}

function setTarget(out: FocusTarget, hit: InputIntersection): boolean {
  const { point, pointerPosition } = hit;
  if (!point || !pointerPosition) return false;
  out.point[0] = point.x, out.point[1] = point.y, out.point[2] = point.z;
  out.origin[0] = pointerPosition.x;
  out.origin[1] = pointerPosition.y;
  out.origin[2] = pointerPosition.z;
  return true;
}

/**
 * For runtimes that block a whole game instead of one hand (OpenXR): a laser resting on PetPlay UI
 * must not stop the other hand's walking, so that hand gets the game back while it is in use,
 * unless the hand on the UI is pressing something.
 */
export function blocksWholeGame(
  hands: Record<Hand, { onUi: boolean; inUse: boolean }>,
): boolean {
  const { left, right } = hands;
  if (left.onUi && right.onUi) return true;
  const [ui, free] = left.onUi ? [left, right] : [right, left];
  return ui.onUi && (ui.inUse || !free.inUse);
}

/** Pointer registrations live only as long as their XR controller components. */
export class GameInputBlocking {
  /** One pointer may be registered for both hands. */
  private readonly pointers = new Set<readonly [InputPointer, Hand]>();
  private desktopLooking = false;
  private readonly blocked = { left: false, right: false };
  /** Only by what lets go at once. */
  private readonly loose = { left: false, right: false };
  private readonly targets: Record<Hand, FocusTarget> = {
    left: { point: [0, 0, 0], origin: [0, 0, 0] },
    right: { point: [0, 0, 0], origin: [0, 0, 0] },
  };
  private readonly hasTarget = { left: false, right: false };
  /** The hand's laser holds a display (a desktop window with its own SteamVR input overlay). */
  private readonly display = { left: false, right: false };

  private readonly desktopButtons = new Map<
    Hand,
    { sink: DisplayMouseSink; x: number; y: number }
  >();

  /** M2 from the flat client. Retain the pressed display so release cannot reach another one. */
  desktopRightButton(hand: Hand, down: boolean): boolean {
    const held = this.desktopButtons.get(hand);
    if (!down) {
      this.desktopLooking = false;
      if (!held) return false;
      this.desktopButtons.delete(hand);
      for (const [pointer, pointerHand] of this.pointers) {
        if (pointerHand !== hand || !pointer.getEnabled()) continue;
        const hit = pointer.getIntersection();
        if (!hit?.uv) continue;
        for (let node: InputObject | null = hit.object; node; node = node.parent) {
          if (node.userData.onDisplayMouse !== held.sink) continue;
          held.x = hit.uv.x;
          held.y = 1 - hit.uv.y;
          break;
        }
      }
      held.sink({ kind: "button", button: "right", pressed: false, x: held.x, y: held.y });
      return true;
    }
    if (held) return true;
    for (const [pointer, pointerHand] of this.pointers) {
      if (pointerHand !== hand || !pointer.getEnabled()) continue;
      const hit = pointer.getIntersection();
      if (!hit?.uv || blockingOf(hit.object) === "pass") continue;
      for (let node: InputObject | null = hit.object; node; node = node.parent) {
        if (typeof node.userData.onDisplayMouse !== "function") continue;
        const target = {
          sink: node.userData.onDisplayMouse as DisplayMouseSink,
          x: hit.uv.x,
          y: 1 - hit.uv.y,
        };
        this.desktopButtons.set(hand, target);
        target.sink({ kind: "button", button: "right", pressed: true, x: target.x, y: target.y });
        return true;
      }
    }
    // Looking around must give locomotion back even if a parked hand overlaps PetPlay UI.
    this.desktopLooking = true;
    this.blocked.left = this.blocked.right = false;
    this.hasTarget.left = this.hasTarget.right = false;
    this.display.left = this.display.right = false;
    return false;
  }

  register(pointer: InputPointer, hand: Hand): () => void {
    const entry = [pointer, hand] as const;
    this.pointers.add(entry);
    return () => {
      this.pointers.delete(entry);
    };
  }

  /**
   * `external` is the hand's hit on UI another actor draws (Settings, the wrist menu), which the
   * pointers here cannot see. It is the nearest thing the laser meets, so they are not asked then.
   * `origin` is the controller's position and `aim` its laser's orientation (XYZW), in the same frame.
   */
  priority(
    hand: Hand,
    controlsHeld: boolean,
    external: ExternalRayHit | null = null,
    origin: ArrayLike<number> | null = null,
    aim: ArrayLike<number> | null = null,
  ): number {
    if (this.desktopLooking) return 0;
    let hovered = false;
    let registered = false;
    let targeted = false;
    let ownOverlay = false;
    let loose = !external;
    for (const [pointer, pointerHand] of this.pointers) {
      if (pointerHand !== hand) continue;
      registered = true;
      if (external || !pointer.getEnabled()) continue;
      for (const hit of [pointer.getPointerCapture(), pointer.getIntersection()]) {
        if (!hit) continue;
        const blocking = blockingOf(hit.object);
        if (blocking === "pass") continue;
        hovered = true;
        if (!hit.loose) loose = false;
        if (blocking === "block-own-overlay") ownOverlay = true;
        else if (hit.anywhere && origin && aim) {
          setTargetAhead(this.targets[hand], origin, Array.from(aim));
          targeted = true;
        } else if (!targeted) targeted = setTarget(this.targets[hand], hit);
        break;
      }
    }
    if (external) {
      hovered = true;
      // No plane while a grab's laser is off the UI: the focus overlay stays at its last place.
      const plane = external.cursorPlane;
      if (plane && origin) {
        const target = this.targets[hand];
        for (let i = 0; i < 3; i++) {
          target.point[i] = plane[i]!;
          target.origin[i] = origin[i]!;
        }
        targeted = true;
      }
    }
    // Do not hand a held click/grip/stick back to the game mid-gesture. A controller
    // unmount/disconnect releases the override even if its last sample was held.
    const kept = this.blocked[hand] && !this.loose[hand] && controlsHeld;
    this.blocked[hand] = registered && (hovered || kept);
    this.loose[hand] = hovered && loose;
    // Mid-gesture off the UI the focus overlay stays at its last place.
    // A held gesture that slid off the display keeps it, like the blocking.
    this.display[hand] = this.blocked[hand] && (ownOverlay || (!hovered && this.display[hand]));
    if (!this.blocked[hand] || ownOverlay) this.hasTarget[hand] = false;
    else if (targeted) this.hasTarget[hand] = true;
    return this.blocked[hand] ? OVERLAY_INPUT_PRIORITY : 0;
  }

  /** Whether PetPlay UI holds this hand's controls (the game does not see them). */
  isBlocked(hand: Hand): boolean {
    return this.blocked[hand];
  }

  /** Whether this hand's laser is on a PetPlay display: its desktop takes the keyboard then. */
  isOnDisplay(hand: Hand): boolean {
    return this.display[hand];
  }

  /** The hand's laser hit on PetPlay UI that has no SteamVR overlay of its own, or `null`. */
  focusTarget(hand: Hand): FocusTarget | null {
    return this.hasTarget[hand] ? this.targets[hand] : null;
  }

  reset(): void {
    this.desktopLooking = false;
    this.desktopRightButton("left", false);
    this.desktopRightButton("right", false);
    this.blocked.left = this.blocked.right = false;
    this.hasTarget.left = this.hasTarget.right = false;
    this.display.left = this.display.right = false;
  }
}

export const gameInputBlocking = new GameInputBlocking();
