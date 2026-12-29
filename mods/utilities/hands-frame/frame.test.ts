import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import { FrameGesture, type HandsInput, pictureSize, readiness, viewBetween } from "./frame.ts";

const input = (grips: boolean, trigger = false, more: Partial<HandsInput> = {}): HandsInput => ({
  left: { grip: grips, trigger: false },
  right: { grip: grips, trigger },
  distance: 0.1,
  inView: true,
  ready: true,
  grabbing: false,
  ...more,
});

Deno.test("grips held together make a frame, and a trigger takes the picture once", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true));
  assertEquals(gesture.mode, "off");
  gesture.step(150, input(true));
  assertEquals(gesture.mode, "grips");
  assertEquals(gesture.step(200, input(true, false, { distance: 0.8 })), false);
  assertEquals(gesture.step(210, input(true, true)), true);
  assertEquals(gesture.mode, "off");
  gesture.step(500, input(true, true));
  gesture.step(900, input(true));
  assertEquals(gesture.mode, "off", "until the grips are pressed again");
});

Deno.test("no frame from hands apart, out of view or holding a window", () => {
  for (const more of [{ distance: 0.5 }, { inView: false }, { grabbing: true }]) {
    const gesture = new FrameGesture();
    gesture.step(0, input(true, false, more));
    // Coming together afterwards does not count either.
    gesture.step(200, input(true, false, { ...more, distance: 0.1 }));
    assertEquals(gesture.mode, "off");
  }
});

Deno.test("a trigger does nothing while the frame is too small, also when held as it grows", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true));
  gesture.step(150, input(true));
  assertEquals(gesture.step(200, input(true, true, { ready: false })), false);
  assertEquals(gesture.mode, "grips", "the frame stays");
  assertEquals(gesture.step(210, input(true, true)), false);
  gesture.step(220, input(true));
  assertEquals(gesture.step(230, input(true, true)), true);
});

Deno.test("a picture needs a frame of some size, both ways", () => {
  const ready = (width: number, height: number) =>
    readiness({ quaternion: new THREE.Quaternion(), halfWidth: width / 2, halfHeight: height / 2 });
  assertEquals(readiness(null), 0);
  assertEquals([ready(0.25, 0.2), ready(0.6, 0.05), ready(0.4, 0.15), ready(0.15, 0.4)], [
    0,
    0,
    1,
    1,
  ]);
  assert(ready(0.3, 0.2) > 0 && ready(0.3, 0.2) < 1);
});

Deno.test("letting go of a grip cancels", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true));
  gesture.step(150, input(true));
  gesture.step(200, input(false));
  assertEquals(gesture.mode, "off");
});

Deno.test("from the wrist: no grips needed, and the click that turned it on takes no picture", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(false, true));
  gesture.toggle();
  assertEquals(gesture.step(10, input(false, true)), false);
  gesture.step(20, input(false));
  assertEquals(gesture.step(30, input(false, true)), true);
  gesture.toggle();
  gesture.step(40, input(true));
  assertEquals(gesture.mode, "off", "a grip puts it away");
});

Deno.test("the view between the hands has them at opposite corners", () => {
  const head = new THREE.Matrix4().makeRotationY(0.7).setPosition(1, 1.6, 2);
  const a = new THREE.Vector3(-0.3, 0.1, -0.5).applyMatrix4(head);
  const b = new THREE.Vector3(0.2, -0.2, -0.4).applyMatrix4(head);
  const view = viewBetween(head, a, b)!;
  const inverse = view.quaternion.clone().invert();
  for (const corner of [a, b]) {
    const seen = corner.clone().sub(new THREE.Vector3(1, 1.6, 2)).applyQuaternion(inverse);
    assertAlmostEquals(Math.abs(seen.x / seen.z), view.halfWidth, 1e-6);
    assertAlmostEquals(Math.abs(seen.y / seen.z), view.halfHeight, 1e-6);
  }
  const { width, height } = pictureSize(view);
  assertAlmostEquals(width / height, view.halfWidth / view.halfHeight, 0.01);
  assert(Math.max(width, height) <= 3000);
});

Deno.test("no view behind the head, or between hands that touch", () => {
  const head = new THREE.Matrix4();
  const front = new THREE.Vector3(0, 0, -0.5);
  assertEquals(viewBetween(head, front, new THREE.Vector3(0.1, 0.1, 0.5)), null);
  assertEquals(viewBetween(head, front, front.clone()), null);
});
