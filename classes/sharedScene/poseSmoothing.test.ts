import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { lerpPose, MAX_SMOOTHING_DELAY_MS, PoseSmoother } from "./poseSmoothing.ts";
import type { DisplayPose } from "./displayDelegate.ts";

const at = (x: number, yaw = 0): DisplayPose => ({
  position: [x, 1, 0],
  orientation: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
  scale: [1, 1, 1],
});

Deno.test("poses play back behind real time, interpolated between arrivals", () => {
  const s = new PoseSmoother();
  s.push(at(0), 0, true);
  // A steady 60 Hz stream moving 1 cm per update.
  for (let i = 1; i <= 60; i++) s.push(at(i * 0.01), i * 1000 / 60);
  const delay = s.delayMs();
  assert(delay >= 30 && delay < 60, `delay ${delay}`);
  const now = 1000;
  const shown = s.sample(now)!;
  // The playhead is `delay` behind, between two arrivals, on the straight line between them.
  assertAlmostEquals(shown.position[0], ((now - delay) / (1000 / 60)) * 0.01, 1e-6);
});

Deno.test("jittery arrivals widen the delay; it stays bounded", () => {
  const steady = new PoseSmoother(), jittery = new PoseSmoother();
  steady.push(at(0), 0, true);
  jittery.push(at(0), 0, true);
  let t = 0;
  for (let i = 1; i <= 200; i++) {
    steady.push(at(i), i * 16);
    t += i % 2 ? 4 : 28;
    jittery.push(at(i), t);
  }
  assert(jittery.delayMs() > steady.delayMs());
  assert(jittery.delayMs() <= MAX_SMOOTHING_DELAY_MS);
});

Deno.test("updates stopping settle on the last pose without overshoot", () => {
  const s = new PoseSmoother();
  s.push(at(0), 0, true);
  for (let i = 1; i <= 10; i++) s.push(at(i * 0.1), i * 16);
  assertEquals(s.sample(10_000)!.position[0], 1);
});

Deno.test("after a pause, motion starts from the resting pose, not across the pause", () => {
  const s = new PoseSmoother();
  s.push(at(0), 0, true);
  s.push(at(1), 2000);
  // Just after the new pose arrives the view still shows the rest pose, not a point 99 % across.
  assertEquals(s.sample(2000)!.position[0], 0);
  assertEquals(s.sample(5000)!.position[0], 1);
});

Deno.test("snap shows a pose at once; orientation slerps the short way", () => {
  const s = new PoseSmoother();
  s.push(at(0), 0, true);
  s.push(at(5), 10, true);
  assertEquals(s.sample(10)!.position[0], 5);
  const half = lerpPose(at(0, 0.2), at(0, -0.2), 0.5);
  assertAlmostEquals(half.orientation[1], 0, 1e-9);
  assertAlmostEquals(Math.hypot(...half.orientation), 1, 1e-9);
});
