/**
 * How a notice moves, after Garry's Mod: it is thrown in from outside the corner, overshoots its
 * place in the stack and settles, and at the end backs up a little before flying off. One spring
 * per axis; only the target changes, and the speed carries over.
 *
 * Offsets are in UI pixels from the notice's resting column: `x` grows towards the outside of the
 * view, `y` away from the corner.
 */
import { spring } from "math/time";
import { SPRING_GMOD } from "@petplay/classes/environment/ui/motion.ts";
import { LEAVE_MS } from "./notices.ts";

/** The rest of a notice's time when it stops backing up and flies off. */
const FLY_MS = 200;
/** 4% of a 1080p screen, as in the game. */
const BACK_UP_PX = 77;
/** Where a new notice comes from, and how fast (pixels per second). */
const START_X = 229;
const START_Y = -255;
const START_SPEED_X = -75;
/** A long stall must not fast-forward through the entrance. */
const MAX_STEP_S = 0.1;

export class NoticeMotion {
  private readonly x;
  private readonly y = spring.create(START_Y);

  constructor(private readonly width: number) {
    this.x = spring.create(width + START_X);
    this.x.velocity = START_SPEED_X;
  }

  /** Advances by `delta` seconds towards height `stackY`, with `leftMs` of the notice's time left. */
  step(delta: number, stackY: number, leftMs: number): void {
    const targetX = leftMs >= LEAVE_MS
      ? 0
      : leftMs >= FLY_MS
      ? -BACK_UP_PX
      : this.width * 2 - BACK_UP_PX;
    const { smoothTime, dampingRatio } = SPRING_GMOD;
    const dt = Math.min(delta, MAX_STEP_S);
    spring.update(this.x, targetX, smoothTime, dampingRatio, dt);
    spring.update(this.y, stackY, smoothTime, dampingRatio, dt);
  }

  at(): [x: number, y: number] {
    return [this.x.value, this.y.value];
  }
}
