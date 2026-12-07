/**
 * `PETPLAY_FLIP_OVERLAY_Y=1` inverts the vertical texture bounds of every overlay. A Steam Frame
 * tester saw the whole image upside down (SteamVR 2.18.2, zink on Turnip) where DroidFrame's
 * SteamVR 2.17.10 with the same GL stack shows it upright; this lets a tester confirm a texture
 * orientation difference before PetPlay detects it itself.
 */
export const FLIP_OVERLAY_Y = Deno.env.get("PETPLAY_FLIP_OVERLAY_Y") === "1";

export function withOverlayFlipY<T extends { vMin: number; vMax: number }>(bounds: T): T {
  return FLIP_OVERLAY_Y ? { ...bounds, vMin: bounds.vMax, vMax: bounds.vMin } : bounds;
}

export type NormalizedCrop = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * Convert a top-down normalized crop (`y=0` top, `y=1` bottom) into OpenVR `VRTextureBounds_t`
 * for a top-down texture uploaded to OpenGL (`glTexImage2D` row 0 = top = GL `v=0`) or flipped
 * vertically into a Linux DMA-BUF shared slot.
 *
 * OpenVR maps `TextureType_OpenGL` overlay top to `glV = 1 - vMin` and bottom to `glV = 1 - vMax`,
 * so `vMin = 1 - y` and `vMax = 1 - (y + height)` keeps vertically offset monitor crops aligned
 * instead of inverting `y` across the stitched workspace.
 */
export function textureBoundsForTopDownCrop(
  crop: NormalizedCrop,
): { uMin: number; uMax: number; vMin: number; vMax: number } {
  const x = Math.max(0, Math.min(1, crop.x));
  const y = Math.max(0, Math.min(1, crop.y));
  const width = Math.max(0, Math.min(1 - x, crop.width));
  const height = Math.max(0, Math.min(1 - y, crop.height));
  return {
    uMin: x,
    uMax: x + width,
    vMin: 1 - y,
    vMax: 1 - (y + height),
  };
}

/**
 * Convert a top-down normalized crop (`y=0` top, `y=1` bottom) into OpenVR `VRTextureBounds_t`
 * for a native top-down DirectX / DXGI shared texture (`TextureType_DXGISharedHandle`).
 */
export function textureBoundsForDirectXCrop(
  crop: NormalizedCrop,
): { uMin: number; uMax: number; vMin: number; vMax: number } {
  const x = Math.max(0, Math.min(1, crop.x));
  const y = Math.max(0, Math.min(1, crop.y));
  const width = Math.max(0, Math.min(1 - x, crop.width));
  const height = Math.max(0, Math.min(1 - y, crop.height));
  return {
    uMin: x,
    uMax: x + width,
    vMin: y,
    vMax: y + height,
  };
}
