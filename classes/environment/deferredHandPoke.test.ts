import { assertEquals } from "@std/assert";
import * as THREE from "three/webgpu";
import { type Intersection, Pointer } from "@pmndrs/pointer-events";
import { DeferredHandPoke } from "./deferredHandPoke.ts";

function fixture() {
  const scene = new THREE.Scene();
  const target = new THREE.Object3D();
  scene.add(target);
  const camera = new THREE.PerspectiveCamera();
  const pointer = new Pointer(9091, "poker", {}, {
    isReady: () => true,
  } as never, () => camera);
  const events: string[] = [];
  for (const type of ["pointerdown", "pointerup", "click", "pointercancel"] as const) {
    target.addEventListener(type, () => events.push(type));
  }
  const hit = (z: number, object = target): Intersection => ({
    object, distance: Math.abs(z), point: new THREE.Vector3(), pointOnFace: new THREE.Vector3(),
    localPoint: new THREE.Vector3(), normal: new THREE.Vector3(0, 0, 1),
    pointerPosition: new THREE.Vector3(0, 0, z), pointerQuaternion: new THREE.Quaternion(),
    uv: new THREE.Vector2(0.3, 0.6), details: { type: "sphere" },
  });
  pointer.setIntersection(hit(0.008));
  pointer.commit({ timeStamp: 0 }, false);
  const gate = new DeferredHandPoke(pointer, pointer.down.bind(pointer), pointer.up.bind(pointer));
  return { scene, target, pointer, events, hit, gate };
}

Deno.test("poke entry sends no input; outward release sends exactly one down/up/click", () => {
  const f = fixture();
  f.gate.enter(0, 1, true);
  f.gate.update(50, 1, true, new THREE.Vector3(0, 0, 0.01), f.scene);
  assertEquals(f.events, []);
  assertEquals(f.pointer.getButtonsDown().size, 0);
  f.pointer.setIntersection(f.hit(0.026));
  f.gate.update(100, 1, true, new THREE.Vector3(0, 0, 0.026), f.scene);
  assertEquals(f.events, ["pointerdown", "pointerup", "click"]);
  assertEquals(f.pointer.getButtonsDown().size, 0);
  f.gate.update(115, 1, true, new THREE.Vector3(0, 0, 0.03), f.scene);
  assertEquals(f.events.length, 3);
});

Deno.test("fast withdrawal beyond hover range commits to original target and restores pointer", () => {
  const f = fixture();
  f.gate.enter(0, 1, true);
  const voidObject = new THREE.Object3D();
  voidObject.isVoidObject = true;
  const current = f.hit(0.06, voidObject);
  f.pointer.setIntersection(current);
  f.pointer.setEnabled(false, { timeStamp: 90 }, false);
  f.gate.update(90, 1, true, new THREE.Vector3(0, 0, 0.06), f.scene);
  assertEquals(f.events, ["pointerdown", "pointerup", "click"]);
  assertEquals(f.pointer.getEnabled(), false);
  assertEquals(f.pointer.getIntersection(), current);
});

Deno.test("grab taking over before withdrawal cancels with no pointerdown or desktop press", () => {
  const f = fixture();
  f.gate.enter(0, 1, true);
  f.gate.update(40, 0, true, new THREE.Vector3(0, 0, 0.008), f.scene);
  f.pointer.setIntersection(f.hit(0.03));
  f.gate.update(90, 1, true, new THREE.Vector3(0, 0, 0.03), f.scene);
  assertEquals(f.events, []);
});

Deno.test("tracking loss and removed target never commit on disappearance", () => {
  for (const reason of ["tracking", "removed"]) {
    const f = fixture();
    f.gate.enter(0, 1, true);
    if (reason === "removed") f.scene.remove(f.target);
    f.gate.update(100, 1, reason !== "tracking", new THREE.Vector3(0, 0, 0.04), f.scene);
    assertEquals(f.events, []);
  }
});

Deno.test("sliding off an edge or passing through the surface is not outward withdrawal", () => {
  for (const point of [new THREE.Vector3(0.2, 0, 0.008), new THREE.Vector3(0, 0, -0.05)]) {
    const f = fixture();
    f.gate.enter(0, 1, true);
    const voidObject = new THREE.Object3D();
    voidObject.isVoidObject = true;
    f.pointer.setIntersection(f.hit(0.05, voidObject));
    f.gate.update(100, 1, true, point, f.scene);
    assertEquals(f.events, []);
  }
});

Deno.test("withdrawal follows a rotated target plane and releases pointer capture", () => {
  const f = fixture();
  f.target.rotation.y = Math.PI / 2;
  f.target.position.x = 1;
  f.target.updateWorldMatrix(true, false);
  const entry = f.hit(0.008);
  entry.point.set(1, 0, 0);
  entry.pointOnFace.copy(entry.point);
  entry.pointerPosition.set(1.008, 0, 0);
  f.pointer.setIntersection(entry);
  f.target.addEventListener("pointerdown", () => f.pointer.setCapture(f.target));
  f.gate.enter(0, 1, true);
  f.gate.update(100, 1, true, new THREE.Vector3(1.03, 0, 0), f.scene);
  assertEquals(f.events, ["pointerdown", "pointerup", "click"]);
  assertEquals(f.pointer.getPointerCapture(), undefined);
  assertEquals(f.pointer.getButtonsDown().size, 0);
});


Deno.test("slow in-out poke can pause in contact and still commit on withdrawal", () => {
  const f = fixture();
  f.gate.enter(0, 1, true);
  for (const t of [200, 500, 1000, 2000]) {
    f.gate.update(t, 1, true, new THREE.Vector3(0, 0, 0.01), f.scene);
    assertEquals(f.events, []);
  }
  f.pointer.setIntersection(f.hit(0.026));
  f.gate.update(2400, 1, true, new THREE.Vector3(0, 0, 0.026), f.scene);
  assertEquals(f.events, ["pointerdown", "pointerup", "click"]);
});

Deno.test("slow contact still cancels when grab intent takes over", () => {
  const f = fixture();
  f.gate.enter(0, 1, true);
  f.gate.update(1000, 1, true, new THREE.Vector3(0, 0, 0.01), f.scene);
  f.gate.update(1200, 0, true, new THREE.Vector3(0, 0, 0.01), f.scene);
  f.pointer.setIntersection(f.hit(0.026));
  f.gate.update(2000, 1, true, new THREE.Vector3(0, 0, 0.026), f.scene);
  assertEquals(f.events, []);
});

Deno.test("entry already behind the front face still commits when withdrawing toward the user", () => {
  const f = fixture();
  f.pointer.setIntersection(f.hit(-0.006));
  f.gate.enter(0, 1, true);
  f.gate.update(50, 1, true, new THREE.Vector3(0, 0, -0.01), f.scene);
  assertEquals(f.events, []);
  f.pointer.setIntersection(f.hit(0.026));
  f.gate.update(120, 1, true, new THREE.Vector3(0, 0, 0.026), f.scene);
  assertEquals(f.events, ["pointerdown", "pointerup", "click"]);
});

Deno.test("switching between overlapping label and background retains the entry target", () => {
  const f = fixture();
  const label = new THREE.Object3D();
  f.target.add(label);
  f.gate.enter(0, 1, true);
  f.pointer.setIntersection(f.hit(0.01, label));
  f.gate.update(50, 1, true, new THREE.Vector3(0, 0, 0.01), f.scene);
  assertEquals(f.events, []);
  f.pointer.setIntersection(f.hit(0.026, label));
  f.gate.update(120, 1, true, new THREE.Vector3(0, 0, 0.026), f.scene);
  assertEquals(f.events, ["pointerdown", "pointerup", "click"]);
});

Deno.test("preceding hover preserves backside approach through a sampled plane crossing", () => {
  const f = fixture();
  f.pointer.setIntersection(f.hit(-0.025));
  f.gate.update(0, 1, true, new THREE.Vector3(0, 0, -0.025), f.scene);
  f.pointer.setIntersection(f.hit(0.006));
  f.gate.enter(40, 1, true);
  f.pointer.setIntersection(f.hit(-0.026));
  f.gate.update(120, 1, true, new THREE.Vector3(0, 0, -0.026), f.scene);
  assertEquals(f.events, ["pointerdown", "pointerup", "click"]);
});

Deno.test("a noisy entry sample can recover poke evidence before withdrawal", () => {
  const f = fixture();
  f.gate.enter(0, 0.1, true);
  f.gate.update(20, 0.1, true, new THREE.Vector3(0, 0, 0.008), f.scene);
  assertEquals(f.events, []);
  f.gate.update(60, 0.9, true, new THREE.Vector3(0, 0, 0.008), f.scene);
  f.pointer.setIntersection(f.hit(0.026));
  f.gate.update(120, 0.9, true, new THREE.Vector3(0, 0, 0.026), f.scene);
  assertEquals(f.events, ["pointerdown", "pointerup", "click"]);
});

Deno.test("contact with no positive poke evidence never emits a tap", () => {
  const f = fixture();
  f.gate.enter(0, 0, true);
  f.gate.update(60, 0, true, new THREE.Vector3(0, 0, 0.008), f.scene);
  f.pointer.setIntersection(f.hit(0.026));
  f.gate.update(120, 0, true, new THREE.Vector3(0, 0, 0.026), f.scene);
  assertEquals(f.events, []);
});
