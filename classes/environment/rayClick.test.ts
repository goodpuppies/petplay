// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { assertEquals } from "@std/assert";
import { createRayPointer } from "@pmndrs/pointer-events";
import { RAY_CLICK_MS, rayInputSentAt, rayInputTime } from "./rayClick.ts";

function clicks(down: number, up: number): number {
  const scene = new THREE.Scene();
  const button = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
  button.position.z = -1;
  scene.add(button);
  scene.updateMatrixWorld(true);
  let count = 0;
  // deno-lint-ignore no-explicit-any
  (button as any).addEventListener("click", () => count++);
  const camera = new THREE.PerspectiveCamera();
  const pointer = createRayPointer(
    () => camera,
    { current: new THREE.Object3D() },
    {},
    { clickThresholdMs: RAY_CLICK_MS },
  );
  pointer.move(scene, { timeStamp: down });
  pointer.down({ button: 0, timeStamp: down });
  pointer.move(scene, { timeStamp: up });
  pointer.up({ button: 0, timeStamp: up });
  return count;
}

Deno.test("a short press clicks though the actor gets its release late", async () => {
  const down = rayInputSentAt();
  const up = down + 100;
  const downTime = rayInputTime(down);
  await new Promise((resolve) => setTimeout(resolve, RAY_CLICK_MS + 50));
  assertEquals(clicks(downTime, rayInputTime(up)), 1);
});

Deno.test("a press held for less than the limit clicks, a longer one does not", () => {
  assertEquals(clicks(1000, 1000 + RAY_CLICK_MS - 50), 1);
  assertEquals(clicks(1000, 1000 + RAY_CLICK_MS + 50), 0);
});
