/** VRChat behind PetPlay's UI: where its window's picture is in the view, and the two put together. */
import * as THREE from "three";
import type { EyeTangents } from "@petplay/classes/headsetLens.ts";
import type { WindowFrame } from "@petplay/classes/watchWindow.ts";

/** The left eye, which is the one VRChat's window shows. */
export type GameEye = { quaternion: readonly [number, number, number, number]; lens: EyeTangents };

/**
 * The window shows this much of the eye's picture, from its middle, less what does not fit the
 * window's shape. Measured in the lab (`markdown/vrchat-depth/README.md`) and with a headset.
 */
const SHOWN = 0.7;

/** What of the eye's view a window of this shape shows: the tangents of its edges. */
export function windowTangents(
  { left, right, up, down }: EyeTangents,
  width: number,
  height: number,
): EyeTangents {
  let halfWidth = SHOWN * (left + right) / 2;
  let halfHeight = SHOWN * (up + down) / 2;
  if (halfWidth / halfHeight > width / height) halfWidth = halfHeight * width / height;
  else halfHeight = halfWidth * height / width;
  const x = (right - left) / 2, y = (up - down) / 2;
  return { left: halfWidth - x, right: halfWidth + x, up: halfHeight + y, down: halfHeight - y };
}

/** `frame` without the window's title bar and borders, given the size of what is inside them. */
export function insideWindow(
  { pixels, width, height }: WindowFrame,
  inside: { width: number; height: number } | null,
): WindowFrame {
  const border = inside ? (width - inside.width) / 2 : 0;
  const top = inside ? height - inside.height - border : 0;
  if (!inside || border < 0 || border > 32 || border % 1 || top < 0 || top > 128) {
    return { pixels, width, height };
  }
  const out = new Uint8Array(inside.width * inside.height * 4);
  for (let y = 0; y < inside.height; y++) {
    const from = ((top + y) * width + border) * 4;
    out.set(pixels.subarray(from, from + inside.width * 4), y * inside.width * 4);
  }
  return { pixels: out, ...inside };
}

export type Backdrop = { frame: WindowFrame; eye: GameEye };

/**
 * Puts `ui` over the game, or over `background` where there is none. `ui` is premultiplied RGBA,
 * the bottom row first; the result is opaque RGBA, the top row first.
 */
export function putTogether(
  ui: Uint8Array,
  camera: {
    quaternion: readonly [number, number, number, number];
    fovYDeg: number;
    width: number;
    height: number;
  },
  background: readonly number[],
  game: Backdrop | null,
): Uint8Array {
  const { width, height } = camera;
  const out = new Uint8Array(width * height * 4);
  const halfHeight = Math.tan(THREE.MathUtils.degToRad(camera.fovYDeg) / 2);
  const step = 2 * halfHeight / height;
  const m = new THREE.Matrix4();
  let shown: EyeTangents | null = null;
  if (game) {
    const turn = new THREE.Quaternion(...game.eye.quaternion).invert()
      .multiply(new THREE.Quaternion(...camera.quaternion));
    m.makeRotationFromQuaternion(turn);
    shown = windowTangents(game.eye.lens, game.frame.width, game.frame.height);
  }
  const e = m.elements;
  const pixels = game?.frame.pixels, w = game?.frame.width ?? 0, h = game?.frame.height ?? 0;
  const perX = shown ? w / (shown.left + shown.right) : 0;
  const perY = shown ? h / (shown.up + shown.down) : 0;
  const under = [0, 0, 0];
  for (let row = 0; row < height; row++) {
    const y = halfHeight - (row + 0.5) * step;
    for (let column = 0; column < width; column++) {
      const at = (row * width + column) * 4;
      const from = ((height - 1 - row) * width + column) * 4;
      const clear = 1 - ui[from + 3]! / 255;
      under[0] = background[0]!;
      under[1] = background[1]!;
      under[2] = background[2]!;
      if (clear > 0 && pixels && shown) {
        const x = (column + 0.5 - width / 2) * step;
        // The ray (x, y, -1) as the eye has it.
        const z = -(e[2]! * x + e[6]! * y - e[10]!);
        const u = ((e[0]! * x + e[4]! * y - e[8]!) / z + shown.left) * perX - 0.5;
        const v = (shown.up - (e[1]! * x + e[5]! * y - e[9]!) / z) * perY - 0.5;
        if (z > 0 && u >= -0.5 && v >= -0.5 && u <= w - 0.5 && v <= h - 0.5) {
          const x0 = Math.max(0, Math.floor(u)), y0 = Math.max(0, Math.floor(v));
          const right = x0 < w - 1 ? 4 : 0, below = y0 < h - 1 ? w * 4 : 0;
          const fx = Math.max(0, u - x0), fy = Math.max(0, v - y0);
          const p = (y0 * w + x0) * 4;
          for (let c = 0; c < 3; c++) {
            const q = p + 2 - c; // BGRA
            const a = pixels[q]! * (1 - fx) + pixels[q + right]! * fx;
            const b = pixels[q + below]! * (1 - fx) + pixels[q + below + right]! * fx;
            under[c] = a * (1 - fy) + b * fy;
          }
        }
      }
      for (let c = 0; c < 3; c++) out[at + c] = Math.min(255, ui[from + c]! + under[c]! * clear + 0.5);
      out[at + 3] = 255;
    }
  }
  return out;
}
