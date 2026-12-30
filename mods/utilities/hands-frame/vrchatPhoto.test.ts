import { assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import { unityPoseToRightHanded } from "@petplay/classes/vrcCameraCalibration.ts";
import { cropToFrame, vrchatShot } from "./vrchatPhoto.ts";

const view = (halfWidth: number, halfHeight: number, quaternion = new THREE.Quaternion()) => ({
  halfWidth,
  halfHeight,
  quaternion,
});

Deno.test("VRChat's camera goes to the eyes and looks through the frame, in a scaled world", () => {
  const world = new THREE.Matrix4().compose(
    new THREE.Vector3(-16, -3, 12),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -2.9, 0)),
    new THREE.Vector3(1.3, 1.3, 1.3),
  );
  const eye = new THREE.Vector3(0.4, 1.6, -0.2);
  const quaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.3, 0.8, 0.2, "YXZ"));
  const { pose } = vrchatShot(world, eye, view(0.3, 0.2, quaternion));
  const back = unityPoseToRightHanded(pose);
  const camera = new THREE.Matrix4().compose(
    new THREE.Vector3(...back.position),
    new THREE.Quaternion(...back.quaternion),
    new THREE.Vector3(1, 1, 1),
  ).premultiply(world);
  for (const [x, y, z] of [[0, 0, 0], [0, 0, -1], [1, 0, -1], [0, 1, -1]]) {
    const point = new THREE.Vector3(x, y, z).applyMatrix4(camera);
    const wanted = new THREE.Vector3(x, y, z).multiplyScalar(1.3).applyQuaternion(quaternion).add(
      eye,
    );
    assertAlmostEquals(point.distanceTo(wanted), 0, 1e-4);
  }
});

Deno.test("the photo has the whole frame, and the picture nothing else", () => {
  const photo = { width: 1920, height: 1080, data: new Uint8Array(1920 * 1080 * 4) };
  for (const [w, h] of [[0.4, 0.2], [0.2, 0.4], [0.32, 0.18], [0.06, 0.03]]) {
    const shot = vrchatShot(new THREE.Matrix4(), new THREE.Vector3(), view(w, h));
    const { width, height, data } = cropToFrame(photo, shot);
    assertAlmostEquals(width / height, w / h, 0.02);
    assertEquals(data.length, width * height * 4);
    if (shot.zoom < 150) assertEquals(width === 1920 || height === 1080, true);
  }
});

Deno.test("the picture is the middle of the photo", () => {
  const data = new Uint8Array(16 * 9 * 4).map((_, i) => i >> 2);
  const { width, height, data: cut } = cropToFrame({ data, width: 16, height: 9 }, {
    zoom: 36.45,
    halfWidth: 0.25,
    halfHeight: 0.5,
  });
  assertEquals([width, height, cut[0]], [5, 9, 5]);
});
