import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import {
  aboutToFrame,
  controllersApart,
  diagonalBetween,
  FrameGesture,
  FrameTurn,
  type HandsInput,
  pictureSize,
  readiness,
  seriesPlaces,
  viewBetween,
  windowLayout,
} from "./frame.ts";

const hand = (grip: boolean, trigger = false, holding = false) => ({ grip, trigger, holding });
const input = (grips: boolean, trigger = false, more: Partial<HandsInput> = {}): HandsInput => ({
  left: hand(grips),
  right: hand(grips, trigger),
  distance: 0.05,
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
  for (const distance of [0.08, 0.14, 0.5]) {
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

Deno.test("letting go of both grips cancels, and of one does not", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true));
  for (const [ms, more] of [[200, { left: hand(false) }], [900, { right: hand(false) }]] as const) {
    gesture.step(ms, input(true, false, more));
    gesture.step(ms + 600, input(true, false, more));
    assertEquals(gesture.mode, "grips", "the other hand holds it");
  }
  assertEquals(
    gesture.step(1600, input(true, true, { left: hand(false) })),
    true,
    "with a picture",
  );

  const lets = new FrameGesture();
  lets.step(0, input(true));
  lets.step(200, input(false));
  lets.step(250, input(true));
  assertEquals(lets.mode, "grips", "they only slipped");
  lets.step(300, input(false));
  lets.step(400, input(false));
  assertEquals(lets.mode, "off");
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

Deno.test("the left trigger takes no picture", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true));
  assertEquals(gesture.step(200, input(true, false, { left: hand(true, true) })), false);
  assertEquals(gesture.step(210, input(true, true, { left: hand(true, true) })), true);
});

Deno.test("the frame is level however the head is tilted", () => {
  const eye = new THREE.Vector3(0, 1.6, 0);
  const a = new THREE.Vector3(-0.2, 1.7, -0.5), b = new THREE.Vector3(0.2, 1.4, -0.5);
  const views = [0, 0.5, -0.4].map((tilt) =>
    viewBetween(new THREE.Matrix4().makeRotationZ(tilt).setPosition(eye), a, b)!
  );
  for (const { quaternion, halfWidth } of views) {
    assertAlmostEquals(new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion).y, 0, 1e-6);
    assertAlmostEquals(halfWidth, views[0].halfWidth, 1e-6);
  }
});

Deno.test("with the trigger held the frame turns with the hands and keeps its shape", () => {
  const head = new THREE.Matrix4();
  const hands = (angle: number, size = 0.3) =>
    [1, -1].map((side) =>
      new THREE.Vector3(side * Math.cos(angle) * size, side * Math.sin(angle) * size, -0.5)
    ) as [THREE.Vector3, THREE.Vector3];
  const frame = new FrameTurn();
  const step = (trigger: boolean, angle: number, size?: number, snap = true) => {
    const corners = hands(angle, size);
    frame.step(true, trigger, diagonalBetween(head, ...corners), snap);
    const { halfWidth, halfHeight, quaternion } = viewBetween(head, ...corners, frame.turn)!;
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion);
    return { shape: halfWidth / halfHeight, turned: Math.atan2(right.y, right.x) };
  };
  const before = step(false, 0.5);
  assertAlmostEquals(before.turned, 0, 1e-6);
  step(true, 0.5);
  assertAlmostEquals(step(true, 0.53).turned, 0, 1e-6, "nearly level is level");
  assertAlmostEquals(step(true, 0.53, undefined, false).turned, 0.03, 1e-6, "unless that is off");
  step(true, 0.7);
  const after = step(true, 0.9, 0.4);
  assertAlmostEquals(after.turned, 0.4, 1e-6);
  assertAlmostEquals(after.shape, before.shape, 1e-6);
  const letGo = step(false, 0.6);
  assertAlmostEquals(letGo.turned, 0.4, 1e-6, "it stays, and the hands shape it again");
  assert(Math.abs(letGo.shape - before.shape) > 0.1);
  frame.step(false, false, null, true);
  assertEquals(frame.turn, 0, "the next frame is level");
});

Deno.test("a trigger that was already held does not turn a new frame", () => {
  const frame = new FrameTurn();
  frame.step(false, true, 0.5, true);
  frame.step(true, true, 0.5, true);
  frame.step(true, true, 1, true);
  assertEquals([frame.turn, frame.turning], [0, false]);
});

Deno.test("a wide frame turned on its side is a tall one, and the picture is upright", () => {
  const head = new THREE.Matrix4();
  for (const way of [1, -1]) {
    const frame = new FrameTurn();
    const view = (angle: number) => {
      const x = 0.2 * Math.cos(angle), y = 0.2 * Math.sin(angle);
      const corners = [new THREE.Vector3(x, y, -0.5), new THREE.Vector3(-x, -y, -0.5)] as const;
      frame.step(true, true, diagonalBetween(head, ...corners), true);
      return viewBetween(head, ...corners, frame.turn)!;
    };
    frame.step(true, false, 0.5, true);
    const wide = view(0.5);
    assert(wide.halfWidth > wide.halfHeight);
    let tall = wide;
    // A little less than a quarter.
    for (let i = 1; i <= 77; i++) tall = view(0.5 + way * i * 0.02);
    assertEquals(frame.turn, 0);
    assertAlmostEquals(tall.halfHeight / tall.halfWidth, wide.halfWidth / wide.halfHeight, 0.15);
    for (let i = 77; i <= 157; i++) view(0.5 + way * i * 0.02);
    assertEquals(frame.turn, 0, "upside down is upright");
  }
});

Deno.test("a frame that stays takes a picture with each pull, until it is let go", () => {
  const gesture = new FrameGesture();
  gesture.step(0, input(true), true);
  const pulls = [true, true, false, true, false].map((trigger, i) =>
    gesture.step(200 + i * 10, input(true, trigger), true)
  );
  assertEquals(pulls, [true, false, false, true, false]);
  assertEquals(gesture.mode, "grips");
  gesture.step(500, input(false), true);
  assertEquals(gesture.mode, "off");
});

Deno.test("the pictures of a series are beside each other, facing the eyes, and do not overlap", () => {
  const eye = new THREE.Vector3(1, 1.6, 2);
  const looking = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.2, 0.8, 0, "YXZ"));
  const picture = (width: number, height: number) => ({
    position: [0, 0, 0] as const,
    quaternion: [0, 0, 0, 1] as const,
    distance: 0.6,
    width,
    height,
  });
  const one = [picture(0.4, 0.3)];
  assertEquals(seriesPlaces(one, eye, looking), one);
  for (const count of [2, 3, 5, 9, 20]) {
    const taken = Array.from({ length: count }, (_, i) => picture(0.2 + i % 3 * 0.1, 0.3));
    const places = seriesPlaces(taken, eye, looking);
    const corners = places.map((place, i) => {
      assertAlmostEquals(place.width / place.height, taken[i]!.width / taken[i]!.height, 1e-6);
      const { pixelSize, width, height, lower } = windowLayout(place, 0);
      const turned = new THREE.Quaternion(...place.quaternion);
      const forward = new THREE.Vector3(...place.position).sub(eye).normalize();
      assert(forward.dot(new THREE.Vector3(0, 0, -1).applyQuaternion(turned)) > 0.95);
      // Seen from the eyes, in the direction of the row and the column.
      return [[-1, -1], [1, 1]].map(([x, y]) => {
        const at = new THREE.Vector3(x * width / 2, y * height / 2, 0).multiplyScalar(pixelSize)
          .add(new THREE.Vector3(0, lower, 0)).applyQuaternion(turned)
          .add(new THREE.Vector3(...place.position)).sub(eye).applyAxisAngle(
            new THREE.Vector3(0, 1, 0),
            -0.8,
          );
        return { yaw: Math.atan2(at.x, -at.z), pitch: Math.atan2(at.y, Math.hypot(at.x, at.z)) };
      });
    });
    corners.forEach(([a, b], i) =>
      corners.slice(i + 1).forEach(([c, d]) =>
        assert(
          b!.yaw < c!.yaw || d!.yaw < a!.yaw || b!.pitch < c!.pitch || d!.pitch < a!.pitch,
          `${count} pictures`,
        )
      )
    );
    const wide = corners.flat().map(({ yaw }) => Math.abs(yaw));
    assert(Math.max(...wide) < 1.3, `${count} pictures are in front`);
  }
});

Deno.test("the game loses the grips as the hands come together, before they are pressed", () => {
  const near = { distance: 0.08, inView: true, idle: true, walking: false };
  assertEquals(aboutToFrame(false, near), true);
  assertEquals(aboutToFrame(false, { ...near, idle: false }), false, "walking goes on");
  assertEquals(aboutToFrame(false, { ...near, inView: false }), false);
  assertEquals(aboutToFrame(false, { ...near, distance: 0.1 }), false);
  assertEquals(aboutToFrame(true, { ...near, distance: 0.1, idle: false }), true, "no flicker");
  assertEquals(aboutToFrame(true, { ...near, walking: true }), false, "the sticks still walk");
  assertEquals(aboutToFrame(true, { ...near, distance: 0.12 }), false);
});
