import { assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import { insideWindow, putTogether, windowTangents } from "./game.ts";

const lens = { left: 1.4, right: 0.9, up: 1, down: 1.3 };

Deno.test("the window shows the middle of the eye's view, in the window's shape", () => {
  const wide = windowTangents(lens, 1920, 1000);
  assertAlmostEquals(wide.left + wide.right, 0.7 * 2.3, 1e-9);
  assertAlmostEquals((wide.up + wide.down) / (wide.left + wide.right), 1000 / 1920, 1e-9);
  assertAlmostEquals(wide.right - wide.left, -0.5, 1e-9);
  assertAlmostEquals(wide.up - wide.down, -0.3, 1e-9);
  const tall = windowTangents(lens, 500, 1000);
  assertAlmostEquals(tall.up + tall.down, 0.7 * 2.3, 1e-9);
});

Deno.test("the title bar is cut off, and a size that cannot be right changes nothing", () => {
  const frame = { pixels: Uint8Array.from({ length: 2 * 5 * 4 }, (_, i) => i >> 3), width: 2, height: 5 };
  const inside = insideWindow(frame, { width: 2, height: 3 });
  assertEquals([inside.width, inside.height, inside.pixels[0], inside.pixels.length], [2, 3, 2, 24]);
  assertEquals(insideWindow(frame, { width: 4, height: 3 }).height, 5);
  assertEquals(insideWindow(frame, null).height, 5);
});

Deno.test("each point of the game is in the picture where the eye saw it, under the UI", () => {
  const eye = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.5, 0.1));
  const width = 320, height = 160, shown = windowTangents(lens, width, height);
  // Red and green (BGRA) say where in the window a pixel is.
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels.set([0, y, x / 2, 255], (y * width + x) * 4);
  }
  const quaternion = eye.clone().multiply(
    new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.1, 0.15, 0)),
  );
  const camera = {
    quaternion: quaternion.toArray() as [number, number, number, number],
    fovYDeg: 40,
    width: 100,
    height: 80,
  };
  const ui = new Uint8Array(100 * 80 * 4);
  ui.set([10, 20, 30, 255], 0); // the bottom left corner
  const out = putTogether(ui, camera, [1, 2, 3], {
    frame: { pixels, width, height },
    eye: { quaternion: eye.toArray() as [number, number, number, number], lens },
  });
  assertEquals([...out.slice(79 * 100 * 4, 79 * 100 * 4 + 4)], [10, 20, 30, 255]);
  const project = new THREE.PerspectiveCamera(40, 100 / 80, 0.1, 10);
  project.quaternion.copy(quaternion);
  project.updateMatrixWorld();
  for (const [px, py] of [[160, 80], [120, 60], [150, 100]] as const) {
    const point = new THREE.Vector3(
      -shown.left + (px + 0.5) / width * (shown.left + shown.right),
      shown.up - (py + 0.5) / height * (shown.up + shown.down),
      -1,
    ).applyQuaternion(eye).project(project);
    const x = Math.round((point.x + 1) * 50 - 0.5), y = Math.round((1 - point.y) * 40 - 0.5);
    const at = (y * 100 + x) * 4;
    assertAlmostEquals(out[at]! * 2, px, 4);
    assertAlmostEquals(out[at + 1]!, py, 3);
  }
});

Deno.test("without a game, translucent UI is over the plain background", () => {
  const camera = { quaternion: [0, 0, 0, 1] as const, fovYDeg: 40, width: 1, height: 1 };
  assertEquals([...putTogether(new Uint8Array([50, 0, 0, 51]), camera, [100, 100, 100], null)], [130, 80, 80, 255]);
});
