import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import {
  controllersApart,
  FrameGesture,
  type HandsInput,
  pictureSize,
  readiness,
  viewBetween,
} from "./frame.ts";

const hand = (grip: boolean, trigger = false, holding = false) => ({ grip, trigger, holding });
const input = (grips: boolean, trigger = false, more: Partial<HandsInput> = {}): HandsInput => ({
  left: hand(grips),
  right: hand(grips, trigger),
  distance: 0.07,
  inView: true,
  ready: true,
  ...more,
});

Deno.test("grips held together make a frame, and a trigger takes the picture once", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true));
  assertEquals(gesture.mode, "grips");
  assertEquals(gesture.step(200, input(true, false, { distance: 0.8 })), false);
  assertEquals(gesture.step(210, input(true, true)), true);
  assertEquals(gesture.mode, "off");
  gesture.step(500, input(true, true));
  gesture.step(900, input(true));
  assertEquals(gesture.mode, "off", "until the grips are pressed again");
});

Deno.test("hands that are apart when the grips are pressed never make a frame", () => {
  for (const distance of [0.1, 0.14, 0.5]) {
    const gesture = new FrameGesture();
    gesture.step(0, input(true, false, { distance }));
    gesture.step(50, input(true));
    assertEquals(gesture.mode, "off", "they came together to shrink a window");
  }
});

Deno.test("the distance is between the handles, however they are held", () => {
  const at = (x: number, z: number, turned = 0) =>
    new THREE.Matrix4().makeRotationY(turned).setPosition(x, 0, z);
  assertAlmostEquals(controllersApart(at(-0.04, 0), at(0.04, 0)), 0.08, 1e-6);
  const inward = Math.PI / 2;
  assertAlmostEquals(controllersApart(at(-0.12, 0, -inward), at(0.12, 0, inward)), 0.08, 1e-6);
  assertAlmostEquals(controllersApart(at(0, 0), at(0, 0.05)), 0, 1e-6);
});

Deno.test("touching hands may come into view just after the grips are pressed, not long after", () => {
  for (const [ms, mode] of [[600, "grips"], [1500, "off"]] as const) {
    for (const more of [{ inView: false }, { left: hand(true, true) }]) {
      const gesture = new FrameGesture();
      gesture.step(0, input(true, false, more));
      assertEquals(gesture.mode, "off");
      gesture.step(ms, input(true));
      assertEquals(gesture.mode, mode);
    }
  }
});

Deno.test("a laser on a window does not stop it, but resizing one with both hands does", () => {
  const both = { left: hand(true, false, true), right: hand(true, false, true) };
  const grabs = new FrameGesture();
  grabs.step(0, input(false, false, { left: hand(true, false, true) }));
  grabs.step(150, input(true, false, both));
  assertEquals(grabs.mode, "grips", "both windows were only just grabbed");

  const joins = new FrameGesture();
  joins.step(0, input(false, false, { left: hand(true, false, true) }));
  joins.step(300, input(true, false, both));
  joins.step(900, input(true, false, both));
  assertEquals(joins.mode, "off", "the left hand was carrying a window");

  const shrinks = new FrameGesture();
  shrinks.step(0, input(true, false, { ...both, distance: 0.5 }));
  shrinks.step(300, input(true, false, both));
  assertEquals(shrinks.mode, "off", "the hands came together with it");
});

Deno.test("a trigger does nothing while the frame is too small, also when held as it grows", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true));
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
  assertEquals([ready(0.14, 0.14), ready(0.6, 0.04), ready(0.25, 0.07), ready(0.07, 0.25)], [
    0,
    0,
    1,
    1,
  ]);
  assert(ready(0.18, 0.1) > 0 && ready(0.18, 0.1) < 1);
});

Deno.test("letting go of a grip cancels", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true));
  gesture.step(200, input(false));
  gesture.step(250, input(true));
  assertEquals(gesture.mode, "grips", "it only slipped");
  gesture.step(300, input(false));
  gesture.step(400, input(false));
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

Deno.test("no view behind the head, and a small one between hands that touch", () => {
  const head = new THREE.Matrix4();
  const front = new THREE.Vector3(0, 0, -0.5);
  assertEquals(viewBetween(head, front, new THREE.Vector3(0.1, 0.1, 0.5)), null);
  const flat = viewBetween(head, front, front.clone())!;
  assert(flat.halfWidth > 0 && flat.halfHeight > 0);
  assertEquals(readiness(flat), 0);
});
