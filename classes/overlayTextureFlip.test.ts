import { assertAlmostEquals } from "@std/assert";
import { textureBoundsForTopDownCrop } from "./overlayTextureFlip.ts";

Deno.test("textureBoundsForTopDownCrop preserves full-frame OpenGL flip", () => {
  const bounds = textureBoundsForTopDownCrop({ x: 0, y: 0, width: 1, height: 1 });
  assertAlmostEquals(bounds.uMin, 0);
  assertAlmostEquals(bounds.uMax, 1);
  assertAlmostEquals(bounds.vMin, 1);
  assertAlmostEquals(bounds.vMax, 0);
});

Deno.test("textureBoundsForTopDownCrop keeps vertically offset monitors aligned", () => {
  // DISPLAY1 (0, 0, 1920x1080) and DISPLAY2 (1920, -201, 1920x1080) -> stitched 3840x1281.
  const h = 1080 / 1281;
  const offset = 201 / 1281;

  // DISPLAY1 occupies the bottom 1080px of the stitched canvas (top-down y = offset..1).
  // OpenVR samples OpenGL top at glV = 1 - vMin and bottom at glV = 1 - vMax.
  const d1 = textureBoundsForTopDownCrop({ x: 0, y: offset, width: 0.5, height: h });
  assertAlmostEquals(d1.uMin, 0);
  assertAlmostEquals(d1.uMax, 0.5);
  assertAlmostEquals(1 - d1.vMin, offset);
  assertAlmostEquals(1 - d1.vMax, 1);

  // DISPLAY2 occupies the top 1080px of the stitched canvas (top-down y = 0..h).
  const d2 = textureBoundsForTopDownCrop({ x: 0.5, y: 0, width: 0.5, height: h });
  assertAlmostEquals(d2.uMin, 0.5);
  assertAlmostEquals(d2.uMax, 1);
  assertAlmostEquals(1 - d2.vMin, 0);
  assertAlmostEquals(1 - d2.vMax, h);
});
