import { assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import {
  nativePanelAttachment,
  nativePanelCamera,
  nativePointerQuad,
  nativeStereoBoxQuad,
  nativeTextureSize,
  stripReadyNativePanels,
} from "./nativeOverlayPanels.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

Deno.test("nativeTextureSize: rounds up in 64px / 128px steps and caps at max", () => {
  assertEquals(nativeTextureSize(10), 64);
  assertEquals(nativeTextureSize(64), 64);
  assertEquals(nativeTextureSize(65), 128);
  assertEquals(nativeTextureSize(2048), 2048);
  assertEquals(nativeTextureSize(2049), 2176);
  assertEquals(nativeTextureSize(9999, 4096), 4096);
});

Deno.test("nativePanelCamera: frames a rotated/scaled root rectangle with overflow margin", () => {
  const mat = new THREE.Matrix4().compose(
    new THREE.Vector3(0.3, 1.4, -1.2),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0.1, 0.4, 0)),
    new THREE.Vector3(0.8, 0.5, 1),
  );
  const cam = nativePanelCamera({
    worldMatrix: new Float32Array(mat.elements),
    pixelWidth: 800,
    pixelHeight: 500,
  });
  assertEquals(cam != null, true);
  assertAlmostEquals(cam!.widthMeters, 0.8 * 1.04, 1e-5);
  assertEquals(cam!.textureWidth % 64, 0);
  assertEquals(cam!.textureHeight % 64, 0);
});

Deno.test("nativePanelAttachment: composes device-local placement directly without pose noise", () => {
  const localMat = new THREE.Matrix4().compose(
    new THREE.Vector3(0, 0.1, 0),
    new THREE.Quaternion(),
    new THREE.Vector3(0.3, 0.2, 1), // root scale must be stripped
  );
  const tipOffset = new THREE.Matrix4().makeTranslation(0, 0, -0.05);
  const handPoseA = new THREE.Matrix4().makeTranslation(0.2, 1.1, -0.4);
  const handPoseB = new THREE.Matrix4().makeTranslation(5.7, -2.3, 9.1);
  const anchor = { space: "left-hand" as const, localMatrix: new Float64Array(localMat.elements) };

  const attachedA = nativePanelAttachment(anchor, new Float32Array(16), {
    "left-hand": { index: 3, pose: handPoseA.elements, anchorToDevice: tipOffset.elements },
  });
  const attachedB = nativePanelAttachment(anchor, new Float32Array(16), {
    "left-hand": { index: 3, pose: handPoseB.elements, anchorToDevice: tipOffset.elements },
  });
  assertEquals(attachedA?.index, 3);
  assertAlmostEquals(attachedA!.relative[13]!, 0.1, 1e-6);
  assertAlmostEquals(attachedA!.relative[14]!, -0.05, 1e-6);
  // Bit-identical regardless of where the tracked device moved in world space!
  assertEquals(Array.from(attachedA!.relative), Array.from(attachedB!.relative));

  // Frozen grab must not attach to the moving controller.
  assertEquals(
    nativePanelAttachment(
      { space: "left-hand", follow: true, localMatrix: new Float64Array(localMat.elements) },
      new Float32Array(16),
      { "left-hand": { index: 3, pose: handPoseA.elements, anchorToDevice: tipOffset.elements } },
      new Set(["left-hand"]),
    ),
    null,
  );
});

Deno.test("stripReadyNativePanels: only strips confirmed ready surfaces and preserves depth stand-in", () => {
  const bg = { rootIndex: 0, data: new Float32Array(16) } as never;
  const fg = { rootIndex: 1, data: new Float32Array(16) } as never;
  const payload = {
    ui: {
      panels: [bg, fg],
      texts: [{ rootIndex: 0 }, { rootIndex: 1 }],
      images: [],
      surfaces: [
        {
          surfaceId: "ui-ready",
          rootIndex: 0,
          worldMatrix: new Float32Array(16),
          pixelWidth: 400,
          pixelHeight: 300,
          contentRevision: 1,
          depthPanelIndex: 0,
        },
        {
          surfaceId: "ui-pending",
          rootIndex: 1,
          worldMatrix: new Float32Array(16),
          pixelWidth: 400,
          pixelHeight: 300,
          contentRevision: 1,
          depthPanelIndex: 1,
        },
      ],
    },
  } as unknown as WebXRRaythreeRenderPayload;

  const stripped = stripReadyNativePanels(payload, new Set(["ui-ready"]));
  assertEquals(stripped.ui.panels.length, 1);
  assertEquals(stripped.ui.panels[0], fg);
  assertEquals(stripped.ui.texts.length, 1);
  assertEquals(stripped.ui.depthOnlyPanels?.length, 1);
  assertEquals(stripped.ui.depthOnlyPanels?.[0], bg);
});

Deno.test("nativeStereoBoxQuad: places quad on nearer box face from GeometryAsset bounds", () => {
  const world = new THREE.Matrix4().makeTranslation(0, 1.4, -1.0).elements;
  const bounds = {
    min: [-0.4, -0.25, -0.03] as [number, number, number],
    max: [0.4, 0.25, 0.03] as [number, number, number],
  };
  const head = [0, 1.4, 0];
  const leftEye = [-0.032, 1.4, 0];
  const rightEye = [0.032, 1.4, 0];
  const quad = nativeStereoBoxQuad(world, bounds, head, leftEye, rightEye);
  assertEquals(quad != null, true);
  // Nearer face is at z = -1.0 + 0.03 = -0.97
  assertAlmostEquals(quad!.pose[14]!, -0.97, 1e-5);
  assertEquals(quad!.redrawAfter >= 0.002, true);
  // Head inside/too close returns null so the outline stays in the eye image
  assertEquals(nativeStereoBoxQuad(world, bounds, [0, 1.4, -0.96], [-0.032, 1.4, -0.96], [0.032, 1.4, -0.96]), null);
});

Deno.test("nativeStereoBoxQuad: an off-axis view grows the quad instead of dropping it", () => {
  // A 30 x 20 x 3 cm box turned 50° from the head used to fall back to the eye image, where
  // every panel quad covers it.
  const world = new THREE.Matrix4().makeRotationY(50 * Math.PI / 180).elements;
  const bounds = {
    min: [-0.15, -0.1, -0.015] as [number, number, number],
    max: [0.15, 0.1, 0.015] as [number, number, number],
  };
  const quad = nativeStereoBoxQuad(world, bounds, [0, 0, 1], [-0.032, 0, 1], [0.032, 0, 1]);
  assertEquals(quad != null, true);
  assertEquals(quad!.width > 0.3 + 0.03, true);
});

Deno.test("nativeStereoBoxQuad: a long thin box seen from the side uses its long face", () => {
  // A laser's edit handle (2 × 2 × 9 cm, z along the beam) seen from beside and above: on its
  // end cap it gave up and fell back behind every panel quad.
  const world = new THREE.Matrix4().identity().elements;
  const bounds = {
    min: [-0.01, -0.01, -0.045] as [number, number, number],
    max: [0.01, 0.01, 0.045] as [number, number, number],
  };
  const head = [0.4, 0.2, 0];
  const quad = nativeStereoBoxQuad(world, bounds, head, [0.4, 0.2, -0.032], [0.4, 0.2, 0.032]);
  assertEquals(quad != null, true);
  // Lies across x: the face at x = +0.01, as long as the beam.
  assertAlmostEquals(quad!.pose[12]!, 0.01, 1e-5);
  assertEquals(Math.max(quad!.width, quad!.height) >= 0.09, true);
});

Deno.test("nativePointerQuad: the cursor dot faces the head, not the surface under it", () => {
  // A 1 cm dot lying in a panel turned 70° from the head.
  const world = new THREE.Matrix4().makeRotationY(70 * Math.PI / 180).setPosition(0, 1.4, -1)
    .elements;
  const bounds = {
    min: [-0.005, -0.005, 0] as [number, number, number],
    max: [0.005, 0.005, 0] as [number, number, number],
  };
  const quad = nativePointerQuad(world, bounds, [0, 1.4, 0]);
  assertEquals(quad?.kind, "dot");
  // Its normal (pose z) points at the head: +z from the dot.
  assertAlmostEquals(quad!.pose[8]!, 0, 1e-5);
  assertAlmostEquals(quad!.pose[10]!, 1, 1e-5);
  assertAlmostEquals(quad!.width, 0.01, 1e-5);
});
