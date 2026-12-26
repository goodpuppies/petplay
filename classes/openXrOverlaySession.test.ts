import { assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import { DirectOpenVrInputSource } from "./directOpenVrInputSource.ts";
import { type OpenXrHandInput, projectionFromFov } from "./openXrOverlaySession.ts";

Deno.test("projectionFromFov matches three's off-centre frustum", () => {
  const fov = { angleLeft: -0.9, angleRight: 0.7, angleUp: 0.8, angleDown: -0.95 };
  const [near, far] = [0.05, 100];
  const expected = new THREE.Matrix4().makePerspective(
    Math.tan(fov.angleLeft) * near,
    Math.tan(fov.angleRight) * near,
    Math.tan(fov.angleUp) * near,
    Math.tan(fov.angleDown) * near,
    near,
    far,
  ).elements;
  projectionFromFov(fov, near, far).forEach((value, i) =>
    assertAlmostEquals(value, expected[i]!, 1e-4)
  );
});

Deno.test("OpenXR input drives the tracking snapshot, and losing it releases everything", () => {
  const source = new DirectOpenVrInputSource();
  const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, -1.1, 0.3));
  const aim = new THREE.Matrix4().compose(
    new THREE.Vector3(0.2, 1.1, -0.4),
    rotation,
    new THREE.Vector3(1, 1, 1),
  ).toArray();
  const right: OpenXrHandInput = {
    aim,
    trigger: 1,
    squeeze: 1,
    stick: [0.25, -0.5],
    rightClick: true,
    middleClick: false,
    jump: true,
    spaceDrag: false,
  };
  source.applyOpenXrInput({ head: aim, hands: { left: null, right } });
  const { hmd, controllers } = source.getSnapshot();
  assertEquals(controllers.left, null);
  const hand = controllers.right!;
  [0.2, 1.1, -0.4].forEach((value, i) => assertAlmostEquals(hand.position[i]!, value, 1e-6));
  const got = new THREE.Quaternion().fromArray(Array.from(hand.quaternion));
  assertAlmostEquals(got.angleTo(rotation), 0, 1e-3);
  assertAlmostEquals(hmd!.position[1]!, 1.1, 1e-6);
  assertEquals([hand.trigger, hand.grab], [1, 1]);
  assertEquals(Array.from(hand.joystick), [0.25, -0.5]);
  assertEquals(source.getDesktopMouseButton("right"), "right");
  assertEquals(source.isJumpPressed(), true);
  assertEquals(source.isPhysicalControllerActive("right"), true);

  source.applyOpenXrInput(null);
  assertEquals(source.getSnapshot().controllers.right, null);
  assertEquals([hand.trigger, hand.grab], [0, 0]);
  assertEquals(source.isJumpPressed(), false);
});
