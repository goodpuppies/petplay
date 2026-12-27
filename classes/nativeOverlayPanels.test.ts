import { assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import {
  carriedCursorPlane,
  nativePanelAttachment,
  nativePanelCamera,
  nativePanelStereoEyes,
  nativePointerQuad,
  nativeStereoBoxQuad,
  nativeStereoMeshGroupQuad,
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
  // Quad is padded by 1 / 0.78 to match the dot texture's transparent anti-aliasing margin.
  assertAlmostEquals(quad!.width, 0.01 / 0.78, 1e-5);
});

Deno.test("nativePointerQuad: plane-locked cursor dot sits flush on tilted surface at fresh ray hit", () => {
  // Controller ray at (0, 1.5, 0) aiming straight along -Z toward a tilted display at z = -1.2
  // whose normal is tilted 45° around Y. Worker's stale dot was at z = -2.0 (way behind!).
  const staleDot = new THREE.Matrix4().compose(
    new THREE.Vector3(0, 1.5, -2.0),
    new THREE.Quaternion(),
    new THREE.Vector3(0.01, 0.01, 0.01),
  );
  const n = new THREE.Vector3(Math.SQRT1_2, 0, Math.SQRT1_2);
  const quad = nativePointerQuad(
    staleDot.elements,
    { min: [-1, -1, 0], max: [1, 1, 0] },
    [0, 1.6, 0],
    [0, 1.5, -1.2, n.x, n.y, n.z],
    2.0,
  );
  assertEquals(quad?.kind, "dot");
  assertEquals(quad?.planeLocked, true);
  // Placed at the exact ray-plane hit (0, 1.5, -1.2) + 2 mm along the tilted surface normal.
  assertAlmostEquals(quad!.pose[12]!, n.x * 0.002, 1e-5);
  assertAlmostEquals(quad!.pose[13]!, 1.5, 1e-5);
  assertAlmostEquals(quad!.pose[14]!, -1.2 + n.z * 0.002, 1e-5);
  // Quad +Z matches the surface normal so it lies flush on the flat surface.
  assertAlmostEquals(quad!.pose[8]!, n.x, 1e-5);
  assertAlmostEquals(quad!.pose[9]!, 0, 1e-5);
  assertAlmostEquals(quad!.pose[10]!, n.z, 1e-5);
});


Deno.test("nativeStereoMeshGroupQuad encloses every articulated mesh corner for both eyes", () => {
  const bounds = new Map([[1, { min: [-1, -1, -1] as const, max: [1, 1, 1] as const }]]);
  const matrices = [
    new THREE.Matrix4().compose(new THREE.Vector3(-0.08, 1.3, -0.4), new THREE.Quaternion(), new THREE.Vector3(0.025, 0.025, 0.025)),
    new THREE.Matrix4().compose(new THREE.Vector3(0.09, 1.26, -0.38), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.4, 0)), new THREE.Vector3(0.01, 0.01, 0.1)),
  ];
  const instances = matrices.map((m) => ({ geometryId: 1, worldMatrix: m.elements }));
  const quad = nativeStereoMeshGroupQuad(instances, bounds, [0, 1.6, 0], [-0.032, 1.6, 0], [0.032, 1.6, 0]);
  assertEquals(quad != null, true);
  for (const eye of [quad!.left, quad!.right]) {
    const pv = new THREE.Matrix4().fromArray(eye.projectionMatrix).multiply(new THREE.Matrix4().fromArray(eye.viewMatrix));
    for (const world of matrices) for (let i = 0; i < 8; i++) {
      const p = new THREE.Vector3(i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1).applyMatrix4(world).applyMatrix4(pv);
      assertEquals(Math.abs(p.x) < 1 && Math.abs(p.y) < 1 && Math.abs(p.z) < 1, true);
    }
  }
  assertEquals(quad!.left.projectionMatrix[8] !== quad!.right.projectionMatrix[8], true);
});

Deno.test("nativeStereoMeshGroupQuad supports close hands and refuses incomplete bounds", () => {
  const bounds = new Map([[1, { min: [-1, -1, -1] as const, max: [1, 1, 1] as const }]]);
  const world = new THREE.Matrix4().makeScale(0.04, 0.06, 0.04).setPosition(0, 1.6, -0.16);
  const instances = [{ geometryId: 1, worldMatrix: world.elements }];
  assertEquals(nativeStereoMeshGroupQuad(instances, bounds, [0, 1.6, 0], [-0.032, 1.6, 0], [0.032, 1.6, 0]) != null, true);
  assertEquals(nativeStereoMeshGroupQuad(instances, new Map(), [0, 1.6, 0], [-0.032, 1.6, 0], [0.032, 1.6, 0]), null);
});

Deno.test("native hand group is stripped only after its single stereo overlay is ready", () => {
  const instances = [1, 2].map((id) => ({ nodeId: id, geometryId: 1, renderProps: { overlayRole: "stereo", overlayKey: "hand.left", dynamicOverlay: true } }));
  const payload = {
    ui: { panels: [], texts: [], images: [], surfaces: [] },
    leftEye: { frame: { instances }, assets: {} },
  } as unknown as WebXRRaythreeRenderPayload;
  payload.rightEye = payload.leftEye;
  assertEquals(stripReadyNativePanels(payload, new Set()).leftEye.frame.instances.length, 2);
  const stripped = stripReadyNativePanels(payload, new Set(["stereo.hand.left"]));
  assertEquals(stripped.leftEye.frame.instances.length, 0);
  assertEquals(stripped.rightEye.frame.instances.length, 0);
});

Deno.test("nativePanelStereoEyes: produces off-axis stereo frustums in front and null behind", () => {
  const mat = new THREE.Matrix4().compose(
    new THREE.Vector3(0, 1.2, -0.8),
    new THREE.Quaternion(),
    new THREE.Vector3(0.6, 0.25, 1),
  );
  const cam = nativePanelCamera({
    worldMatrix: new Float32Array(mat.elements),
    pixelWidth: 600,
    pixelHeight: 250,
  }, 2, 2048);
  assertEquals(cam != null, true);
  const eyes = nativePanelStereoEyes(cam!, [-0.032, 1.3, 0], [0.032, 1.3, 0]);
  assertEquals(eyes != null, true);
  // Left and right off-axis frustums have opposite horizontal shear.
  assertEquals(eyes!.left.projectionMatrix[8]! !== eyes!.right.projectionMatrix[8]!, true);
  // Behind the panel returns null so the caller falls back to mono orthographic.
  assertEquals(nativePanelStereoEyes(cam!, [-0.032, 1.3, -1.5], [0.032, 1.3, -1.5]), null);
});

Deno.test("carriedCursorPlane: the plane moves with the hand to this frame's photons", () => {
  const pose = new THREE.Matrix4().makeRotationY(0.4).setPosition(0.2, 1, -0.3);
  const presentPose = new THREE.Matrix4().makeRotationX(0.3).setPosition(0.25, 1.1, -0.35);
  const point = new THREE.Vector3(0.05, 0.02, -0.1), normal = new THREE.Vector3(0, 0, 1);
  const planeAt = (m: THREE.Matrix4) =>
    [
      ...point.clone().applyMatrix4(m).toArray(),
      ...normal.clone().transformDirection(m).toArray(),
    ] as [number, number, number, number, number, number];
  const devices = { "left-hand": { index: 3, pose: pose.elements, presentPose: presentPose.elements } };
  const anchor = { space: "left-hand" as const, localMatrix: new Float64Array(16) };
  const carried = carriedCursorPlane(anchor, planeAt(pose), devices)!;
  assertEquals(carried.device.index, 3);
  assertEquals(carried.device.pose, presentPose.elements);
  planeAt(presentPose).forEach((v, i) => assertAlmostEquals(carried.plane[i]!, v, 1e-6));

  // A surface in the world, or one placed there by smoothing, carries nothing.
  assertEquals(carriedCursorPlane(undefined, planeAt(pose), devices), null);
  assertEquals(carriedCursorPlane({ ...anchor, smoothing: 0.5 }, planeAt(pose), devices), null);
});
