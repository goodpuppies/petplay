import { assertEquals } from "@std/assert";
import * as THREE from "three";
import { createRayPointer } from "@pmndrs/pointer-events";
import {
  POINTER_SURFACE_KINDS,
  POINTER_SURFACE_RULES,
  type PointerSurfaceKind,
  registerSurfacePointer,
} from "./pointerSurfaces.ts";
import { setOtherActorBehind } from "./externalRayFocus.ts";

type Part = { name: string; at: number; order?: number };

/** A flat thing `at` metres in front of the pointer that takes the laser. */
function plane({ name, at, order }: Part): THREE.Object3D {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
  mesh.name = name;
  mesh.position.z = -at;
  Object.assign(mesh, { pointerEvents: "auto", pointerEventsOrder: order });
  return mesh;
}

function surface(kind: PointerSurfaceKind, ...parts: Part[]): THREE.Object3D {
  const group = new THREE.Group();
  group.userData.pointerSurface = kind;
  group.add(...parts.map(plane));
  return group;
}

/** The name of what a laser through all of `objects` acts on. */
function pointedAt(...objects: THREE.Object3D[]): string {
  // The order things are in the scene must not matter.
  const picks = [objects, objects.toReversed()].map((ordered) => {
    const scene = new THREE.Scene();
    scene.add(...ordered);
    scene.updateMatrixWorld(true);
    const space = new THREE.Object3D();
    const camera = new THREE.PerspectiveCamera();
    const pointer = createRayPointer(() => camera, { current: space }, {});
    registerSurfacePointer(pointer, "right");
    pointer.move(scene, { timeStamp: 0 });
    return pointer.getIntersection()!.object.name;
  });
  assertEquals(picks[0], picks[1]);
  return picks[0]!;
}

Deno.test("of every two kinds of surface the one in front takes the laser, unless a rule says otherwise", () => {
  for (const front of POINTER_SURFACE_KINDS) {
    for (const behind of POINTER_SURFACE_KINDS) {
      const ruled = POINTER_SURFACE_RULES.some((r) => r.front === front && r.takes === behind);
      // A high order on the surface behind changes nothing.
      const hit = pointedAt(
        surface(front, { name: "front", at: 1 }),
        surface(behind, { name: "behind", at: 1.2, order: 100 }),
      );
      assertEquals(hit, ruled ? "behind" : "front", `${front} in front of ${behind}`);
    }
  }
});

Deno.test("a keyboard behind displays takes the laser only if nothing else is between them", () => {
  const display = (at: number) => surface("display", { name: "display", at });
  const keyboard = (at: number) => surface("keyboard", { name: "keyboard", at });
  const picture = (at: number) => surface("window", { name: "picture", at });
  assertEquals(pointedAt(display(1), keyboard(3)), "keyboard");
  assertEquals(pointedAt(display(1), display(1.5), keyboard(3)), "keyboard");
  assertEquals(pointedAt(picture(1), keyboard(1.1)), "picture");
  assertEquals(pointedAt(picture(1), display(2), keyboard(3)), "picture");
  assertEquals(pointedAt(display(1), picture(2), keyboard(3)), "display");
  assertEquals(pointedAt(display(1), keyboard(2), picture(3)), "keyboard");
});

Deno.test("a window of another actor between a display and a keyboard counts too", () => {
  const point = () =>
    pointedAt(
      surface("display", { name: "display", at: 1 }),
      surface("keyboard", { name: "keyboard", at: 2 }),
    );
  try {
    setOtherActorBehind("right", 1.5);
    assertEquals(point(), "display");
    setOtherActorBehind("right", 2.5);
    assertEquals(point(), "keyboard");
    setOtherActorBehind("right", null);
    setOtherActorBehind("left", 1.5);
    assertEquals(point(), "keyboard");
  } finally {
    setOtherActorBehind("right", null);
    setOtherActorBehind("left", null);
  }
});

Deno.test("the order picks between parts of one surface, and the picked part is where it is", () => {
  const display = surface(
    "display",
    { name: "hull", at: 1 },
    { name: "screen", at: 1.1, order: 1 },
  );
  assertEquals(pointedAt(display), "screen");
  // Between the hull and the screen: in front of what can be seen of the display.
  assertEquals(pointedAt(display, surface("window", { name: "card", at: 1.05 })), "card");
});

Deno.test("a surface inside another is its own", () => {
  const display = surface("display", { name: "screen", at: 1, order: 1 });
  display.add(surface("window", { name: "toolbar", at: 0.9 }));
  assertEquals(pointedAt(display), "toolbar");
});

Deno.test("something without a surface is one of its own", () => {
  assertEquals(
    pointedAt(plane({ name: "handle", at: 1 }), plane({ name: "other", at: 2, order: 9 })),
    "handle",
  );
});
