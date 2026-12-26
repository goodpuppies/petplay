import { assertEquals } from "@std/assert";
import { RendererCarry } from "./rendererCarry.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const EMPTY = {
  leftEye: { frame: { instances: [] } },
  rightEye: { frame: { instances: [] } },
  ui: { panels: [], texts: [], images: [], surfaces: [] },
} as unknown as WebXRRaythreeRenderPayload;

Deno.test("letting go mid-push keeps the renderer's status sendable, and still answers", () => {
  const carry = new RendererCarry();
  // As if a frame had shown the push up to 1000 ms.
  (carry as unknown as { shownPushAt: Map<string, number> }).shownPushAt.set("left", 1_000);
  const answers: number[][] = [];
  const { deferred } = carry.release(
    "left",
    undefined,
    () => IDENTITY,
    0,
    { at: 1_050, offset: [0, 0, -1] } as unknown as Parameters<RendererCarry["release"]>[4],
    (pose) => answers.push(pose),
  );
  assertEquals(deferred, true);
  // The renderer's status report includes the held grabs.
  assertEquals(structuredClone(carry.freezes).get("left")?.pose, IDENTITY);
  carry.resolve(EMPTY, {}, {
    renderFrame: 1,
    nowMs: 100,
    displayPeriodMs: 11,
    sceneAgeSeconds: 0,
    presentAtMs: 2_000,
  });
  assertEquals(answers, [IDENTITY]);
});
