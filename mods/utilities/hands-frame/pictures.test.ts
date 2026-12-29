import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { Buffer } from "node:buffer";
import * as THREE from "three";
import { PNG } from "pngjs";
import { picturePlace, windowLayout } from "./frame.ts";
import { encodePng, savePicture } from "./pictures.ts";

const straight = (halfWidth: number, halfHeight: number) => ({
  quaternion: new THREE.Quaternion(),
  halfWidth,
  halfHeight,
});

Deno.test("a picture is shown where its frame was, as large as it looked", () => {
  const place = picturePlace(new THREE.Vector3(1, 1.6, 0), straight(0.3, 0.2), 0.4);
  assertEquals(place.position, [1, 1.6, -0.6]);
  assertAlmostEquals(place.width / place.distance, 0.6, 1e-9);
  const huge = picturePlace(new THREE.Vector3(), straight(1.2, 0.3), 0.7);
  assertAlmostEquals(huge.width / 0.7, 0.9, 1e-9);
  assertAlmostEquals(huge.width / huge.height, 4, 1e-9);
  const tiny = picturePlace(new THREE.Vector3(), straight(0.03, 0.03), 0.4);
  assertAlmostEquals(tiny.width / 0.6, 0.25, 1e-9);
});

Deno.test("the window grows downwards from its picture, by a row for each code", () => {
  const place = picturePlace(new THREE.Vector3(), straight(0.1, 0.1), 0.4);
  const plain = windowLayout(place, 0), coded = windowLayout(place, 2);
  assert(plain.width > plain.pictureWidth);
  assertEquals(coded.height - plain.height, 128);
  // The picture's middle stays where the frame was.
  const middle = (l: typeof plain) => l.lower + (l.height / 2 - l.padding - l.pictureHeight / 2) * l.pixelSize;
  assertAlmostEquals(middle(plain), 0, 1e-9);
  assertAlmostEquals(middle(coded), 0, 1e-9);
});

Deno.test("saving never replaces another picture", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/a.png`;
    const data = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]);
    await Deno.writeFile(path, encodePng({ data, width: 2, height: 1 }, true));
    const taken = new Date(2026, 11, 29, 4, 5, 6);
    const first = await savePicture(path, taken, dir), second = await savePicture(path, taken, dir);
    assertEquals(first, `${dir}/PetPlay/PetPlay 2026-12-29 04.05.06.png`);
    assertEquals(second, `${dir}/PetPlay/PetPlay 2026-12-29 04.05.06 (2).png`);
    assertEquals([...PNG.sync.read(Buffer.from(await Deno.readFile(second))).data], [...data]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
