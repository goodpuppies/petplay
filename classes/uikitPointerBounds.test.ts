import { assert, assertEquals } from "@std/assert";
import * as THREE from "three/webgpu";
import {
  CombinedPointer,
  createGrabPointer,
  createRayPointer,
} from "@pmndrs/pointer-events";
import { Component } from "../submodules/threewebxrwebgpudeno/submodules/uikit/packages/uikit/src/components/component.ts";
import { Container } from "../submodules/threewebxrwebgpudeno/submodules/uikit/packages/uikit/src/components/container.ts";
import { optOutOfSpherecastBounds } from "./uikitPointerBounds.ts";

/** Deterministic, so a failure reproduces. */
function randoms(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

async function scene(rand: () => number) {
  const scene = new THREE.Scene();
  const roots: Container[] = [];
  for (let r = 0; r < 3; r++) {
    const group = new THREE.Group();
    group.position.set(rand() - 0.5, rand() - 0.5, -1 - rand());
    group.rotation.set(rand() - 0.5, rand() - 0.5, rand() - 0.5);
    // One root under a non-uniform scale, where the broad phase must step aside.
    if (r === 2) group.scale.set(1, 1.7, 0.6);
    else group.scale.setScalar(0.5 + rand());
    scene.add(group);
    const root = new Container({
      width: 400,
      height: 300,
      pixelSize: 0.002,
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 4,
      pointerEvents: "auto",
      // deno-lint-ignore no-explicit-any
    } as any);
    for (let i = 0; i < 24; i++) {
      // deno-lint-ignore no-explicit-any
      const key = new Container({ width: 40 + 30 * rand(), height: 30 } as any);
      // deno-lint-ignore no-explicit-any
      key.add(new Container({ width: 12, height: 12, transformTranslateZ: 6 } as any));
      root.add(key);
    }
    group.add(root);
    roots.push(root);
  }
  for (let i = 0; i < 4; i++) {
    for (const root of roots) root.update(16);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  scene.updateMatrixWorld(true);
  return scene;
}

Deno.test("pointers hit the same uikit component with and without the broad phase", async () => {
  const rand = randoms(7);
  const root = await scene(rand);
  const camera = new THREE.PerspectiveCamera();
  const spaces = [new THREE.Object3D(), new THREE.Object3D()];
  const combined = new CombinedPointer(true);
  const pointers = [
    createRayPointer(() => camera, { current: spaces[0] }, {}),
    createGrabPointer(() => camera, { current: spaces[1] }, {}, { radius: 0.05 }),
  ];
  for (const pointer of pointers) combined.register(pointer);

  const bounds = Object.getOwnPropertyDescriptors(Component.prototype);
  const setBounds = (on: boolean) => {
    for (const name of ["raycastBounds", "spherecastBounds"] as const) {
      Object.defineProperty(
        Component.prototype,
        name,
        on ? (bounds as Record<string, PropertyDescriptor>)[name] : { value: null, configurable: true },
      );
    }
  };
  const hits = () =>
    pointers.map((pointer) => {
      const hit = pointer.getIntersection()!;
      return [hit.object.isVoidObject ? 0 : hit.object.id, hit.distance, ...hit.point.toArray()];
    });
  const targets: THREE.Object3D[] = [];
  root.traverse((object) => {
    if (object instanceof Component) targets.push(object);
  });
  const aim = new THREE.Vector3();
  let hitCount = 0;
  try {
    for (let i = 0; i < 1500; i++) {
      aim.setFromMatrixPosition(targets[Math.floor(rand() * targets.length)].matrixWorld);
      // Near misses too: the edge is where a wrong bound would show.
      aim.x += (rand() - 0.5) * 0.1;
      aim.y += (rand() - 0.5) * 0.1;
      spaces[0].position.set(rand() - 0.5, rand() - 0.5, 0.2);
      spaces[0].up.set(0, 1, 0);
      // An object's +z looks at the target; the ray is its -z.
      spaces[0].lookAt(aim);
      spaces[0].rotateY(Math.PI);
      spaces[1].position.copy(aim);
      for (const space of spaces) space.updateMatrix();
      setBounds(false);
      combined.move(root, { timeStamp: i });
      const expected = hits();
      setBounds(true);
      combined.move(root, { timeStamp: i });
      assertEquals(hits(), expected);
      hitCount += expected.filter(([id]) => id !== 0).length;
    }
  } finally {
    setBounds(true);
  }
  assert(hitCount > 1000, `only ${hitCount} hits: the comparison means little`);
});

Deno.test("a component with its own spherecast is cast against from any distance", async () => {
  // deno-lint-ignore no-explicit-any
  const root = new Container({ width: 100, height: 100, pointerEvents: "auto" } as any);
  // deno-lint-ignore no-explicit-any
  const key = new Container({ width: 10, height: 10 } as any);
  root.add(key);
  const scene = new THREE.Scene();
  scene.add(root);
  for (let i = 0; i < 4; i++) {
    root.update(16);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  let casts = 0;
  key.spherecast = () => void casts++;
  const space = new THREE.Object3D();
  space.position.set(50, 0, 0);
  space.updateMatrix();
  const pointer = createGrabPointer(() => new THREE.PerspectiveCamera(), { current: space }, {});
  pointer.move(scene, { timeStamp: 0 });
  assertEquals(casts, 0);
  optOutOfSpherecastBounds(key);
  pointer.move(scene, { timeStamp: 1 });
  assertEquals(casts, 1);
});
