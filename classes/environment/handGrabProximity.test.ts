import { assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three/webgpu";
import { HandGrabProximity, registerHandGrabTarget } from "./handGrabProximity.ts";

Deno.test("grab proximity measures rotated, scaled hulls in world metres and cleans up", () => {
  const scene = new THREE.Scene();
  const box = new THREE.Group();
  box.userData.grabboxSize = [1, 1, 0.1];
  box.position.set(1, 2, -3);
  box.rotation.y = Math.PI / 3;
  box.scale.set(2, 0.5, 3);
  scene.add(box);
  box.updateWorldMatrix(true, false);
  const unregister = registerHandGrabTarget(box);
  try {
    const sampler = new HandGrabProximity();
    // Beyond the local X edge by 5.5 world cm: halfway along the evidence fade.
    const point = new THREE.Vector3(0.5 + 0.055 / 2, 0, 0).applyMatrix4(box.matrixWorld);
    assertAlmostEquals(sampler.sample(scene, point), 0.5);
    assertEquals(sampler.sample(scene, box.position), 1);
    point.set(0.5 + 0.10 / 2, 0, 0).applyMatrix4(box.matrixWorld);
    assertEquals(sampler.sample(scene, point), 0);
    unregister();
    assertEquals(sampler.sample(scene, box.position), 0);
  } finally { unregister(); }
});

Deno.test("hidden ancestors, detached targets and other scenes provide no evidence", () => {
  const scene = new THREE.Scene();
  const parent = new THREE.Group();
  const box = new THREE.Group();
  box.userData.grabboxSize = [1, 1, 1];
  scene.add(parent);
  parent.add(box);
  const unregister = registerHandGrabTarget(box);
  try {
    const sampler = new HandGrabProximity();
    const point = new THREE.Vector3();
    assertEquals(sampler.sample(scene, point), 1);
    parent.visible = false;
    assertEquals(sampler.sample(scene, point), 0);
    parent.visible = true;
    assertEquals(sampler.sample(new THREE.Scene(), point), 0);
    parent.remove(box);
    assertEquals(sampler.sample(scene, point), 0);
  } finally { unregister(); }
});
