import { assertAlmostEquals, assertEquals } from "@std/assert";
import type { ExtractionResult } from "../submodules/raythree/src/ir.ts";
import { forPicture, type PictureCamera, pictureMatrices, ScenePictures } from "./scenePicture.ts";

const camera: PictureCamera = {
  position: [1, 2, 3],
  quaternion: [0, 0, 0, 1],
  fovYDeg: 90,
  width: 200,
  height: 100,
  background: [0, 0, 0, 255],
};

Deno.test("a picture is taken from its camera, with its shape", () => {
  const { viewMatrix, projectionMatrix } = pictureMatrices(camera);
  assertEquals([...viewMatrix.slice(12, 15)], [-1, -2, -3]);
  assertAlmostEquals(projectionMatrix[5]!, 1, 1e-6);
  assertAlmostEquals(projectionMatrix[0]!, 0.5, 1e-6);
});

Deno.test("lasers and the frame itself are not in a picture", () => {
  const instances = [
    { nodeId: 1 },
    { nodeId: 2, renderProps: { overlayRole: "pointer" } },
    { nodeId: 3, renderProps: { overlayRole: "stereo", hiddenInPictures: true } },
    { nodeId: 4, renderProps: { overlayRole: "stereo" } },
  ];
  const shown = forPicture({ frame: { instances } } as unknown as ExtractionResult);
  assertEquals(shown.frame.instances.map((instance) => instance.nodeId), [1, 4]);
});

Deno.test("a picture that cannot be drawn is refused with the reason", async () => {
  const result = await new ScenePictures().take({ ...camera, width: 9000, path: "unused", desktop: false });
  assertEquals(result, { ok: false, error: "bad picture size 9000x100" });
});
