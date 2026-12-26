/**
 * How a notice moves, after Garry's Mod: it is thrown in from outside the corner, overshoots its
 * place in the stack and settles, and at the end backs up a little before flying off. A spring with
 * a lot of friction, with that game's numbers, stepped at a fixed 60 Hz so it looks the same at any frame rate.
 *
 * Offsets are in UI pixels from the notice's resting column: `x` grows towards the outside of the
 * view, `y` away from the corner.
 */
import { LEAVE_MS } from "./notices.ts";

const STEP_S = 1 / 60;
const PULL = 15 * STEP_S;
const FRICTION = 0.95 - 8 * STEP_S;
/** The rest of a notice's time when it stops backing up and flies off. */
const FLY_MS = 200;
/** 4% of a 1080p screen, as in the game. */
const BACK_UP_PX = 77;
/** Where a new notice comes from. */
const START_X = 229;
const START_Y = -255;

export class NoticeMotion {
  x: number;
  y = START_Y;
  private vx = -5;
  private vy = 0;
  private previousX: number;
  private previousY = START_Y;
  private pending = 0;

  constructor(private readonly width: number) {
    this.x = this.previousX = width + START_X;
  }

  /** Advances by `delta` seconds towards height `stackY`, with `leftMs` of the notice's time left. */
  step(delta: number, stackY: number, leftMs: number): void {
    const targetX = leftMs >= LEAVE_MS
      ? 0
      : leftMs >= FLY_MS
      ? -BACK_UP_PX
      : this.width * 2 - BACK_UP_PX;
    // A long stall must not fast-forward through the entrance.
    this.pending += Math.min(delta, 0.1);
    while (this.pending >= STEP_S) {
      this.pending -= STEP_S;
      this.previousX = this.x;
      this.previousY = this.y;
      this.x += this.vx * PULL;
      this.y += this.vy * PULL;
      this.vx = (this.vx + (targetX - this.x) * PULL) * FRICTION;
      this.vy = (this.vy + (stackY - this.y) * PULL) * FRICTION;
    }
  }

  /** The position now, between the last two steps. */
  at(): [x: number, y: number] {
    const t = this.pending / STEP_S;
    return [
      this.previousX + (this.x - this.previousX) * t,
      this.previousY + (this.y - this.previousY) * t,
    ];
  }
}
