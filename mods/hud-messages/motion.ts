/**
 * How a notice moves, after Garry's Mod but calmer: it slides in from outside next to its place in
 * the stack, goes a little past it and settles, and at the end backs up a little before flying off.
 * One spring per axis; only the target changes, and the speed carries over. Heights do not bounce,
 * so notices never swing over each other.
 *
 * Offsets are in UI pixels from the notice's resting column: `x` grows towards the outside of the
 * view, `y` away from the corner.
 */
import { spring } from "math/time";
import type { SpringConfig } from "@petplay/classes/environment/ui/motion.ts";
import { LEAVE_MS } from "./notices.ts";

/** The game's speed; its damping is 0.42, which goes past by a quarter of the way. */
const SIDEWAYS: SpringConfig = { smoothTime: spring.fromResponse(0.44), dampingRatio: 0.7 };
const HEIGHT: SpringConfig = { smoothTime: spring.fromResponse(0.4), dampingRatio: 1 };
/** The rest of a notice's time when it stops backing up and flies off. */
const FLY_MS = 250;
const BACK_UP_PX = 40;
/** Where a new notice comes from: this far outside, and this far below its place. */
const START_X = 229;
const START_BELOW = 30;
/** A long stall must not fast-forward through the entrance. */
const MAX_STEP_S = 0.1;

export class NoticeMotion {
  private readonly x;
  private y: ReturnType<typeof spring.create> | null = null;

  constructor(private readonly width: number) {
    this.x = spring.create(width + START_X);
  }

  /** Advances by `delta` seconds towards height `stackY`, with `leftMs` of the notice's time left. */
  step(delta: number, stackY: number, leftMs: number): void {
    const targetX = leftMs >= LEAVE_MS
      ? 0
      : leftMs >= FLY_MS
      ? -BACK_UP_PX
      : this.width * 2 + START_X;
    this.y ??= spring.create(stackY - START_BELOW);
    const dt = Math.min(delta, MAX_STEP_S);
    spring.update(this.x, targetX, SIDEWAYS.smoothTime, SIDEWAYS.dampingRatio, dt);
    spring.update(this.y, stackY, HEIGHT.smoothTime, HEIGHT.dampingRatio, dt);
  }

  at(): [x: number, y: number] {
    return [this.x.value, this.y?.value ?? 0];
  }
}
