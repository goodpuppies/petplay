// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { WallStyle } from "./types.ts";

/**
 * Generates crisp procedural RGBA DataTextures for wall styles so they work identically in
 * PetPlay's Raylib VR overlay renderer and WebGPU preview without any external image assets.
 * UVs are mapped in meters (1 tile = 0.45m x 0.45m).
 */
export function createWallStyleTexture(style: WallStyle): THREE.DataTexture {
  const size = 128;
  const data = new Uint8Array(size * size * 4);

  const setPixel = (x: number, y: number, alpha: number) => {
    const i = (y * size + x) * 4;
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
    data[i + 3] = Math.round(Math.min(1, Math.max(0, alpha)) * 255);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;

      if (style === "solid") {
        setPixel(x, y, 0.45);
      } else if (style === "grid") {
        const dx = Math.min(u, 1 - u);
        const dy = Math.min(v, 1 - v);
        const lineW = 0.042;
        const onLine = dx < lineW || dy < lineW;
        const soft = Math.max(
          0,
          1 - Math.min(dx, dy) / (lineW * 1.4),
        );
        setPixel(x, y, onLine ? 1.0 : Math.max(0.06, soft * 0.55));
      } else if (style === "bars") {
        // Horizontal architectural scan-bars (2 per tile).
        const band = (v * 2) % 1;
        const dist = Math.min(band, 1 - band);
        const a = dist < 0.09 ? 1.0 : dist < 0.14 ? 0.35 : 0.04;
        setPixel(x, y, a);
      } else {
        // "hex" / diamond-lattice pattern that tiles seamlessly on [0,1]x[0,1].
        const p1 = Math.abs(((u + v) % 0.5) - 0.25);
        const p2 = Math.abs((((u - v) % 0.5) + 0.5) % 0.5 - 0.25);
        const d = Math.min(p1, p2);
        const a = d < 0.022 ? 1.0 : d < 0.036 ? 0.45 : 0.05;
        setPixel(x, y, a);
      }
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}
