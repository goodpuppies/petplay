import * as THREE from "three";
import {
  captureRenderAnchor,
  followFrame,
  type RenderAnchors,
  resolveRenderAnchors,
  setRenderHandAnchors,
  setRenderTrackingFollow,
} from "./overlayRenderTracking.ts";
import { writeStereoRenderViews } from "./overlayRenderCamera.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import {
  decodeWebSocketWorkerMessage,
  encodeWebSocketWorkerMessage,
} from "../submodules/stageforge/src/lib/webSocketWorkerCodec.ts";
function assert(v: unknown, message: string): asserts v {
  if (!v) throw new Error(message);
}
function near(a: number, b: number) {
  assert(Math.abs(a - b) < 1e-5, `${a} != ${b}`);
}
Deno.test("fresh controller tracking preserves target-ray to grip calibration", () => {
  const anchors: RenderAnchors = {};
  const ray = new THREE.Matrix4().makeRotationZ(Math.PI / 2).setPosition(10, 0, 0);
  setRenderHandAnchors(
    anchors,
    "left",
    ray.elements,
    new THREE.Matrix4().makeTranslation(0, 2, 0).elements,
  );
  near(anchors["left-ray"]![12], 10);
  near(anchors["left-hand"]![12], 8);
  near(anchors["left-hand"]![13], 0);
  near(ray.elements[12], 10);
});
Deno.test("render cameras advance with unchanged scene and preserve measured eye separation", () => {
  const left = new THREE.Matrix4().makeTranslation(-.03, 0, 0),
    right = new THREE.Matrix4().makeTranslation(.03, 0, 0);
  const output = {
    leftEyeViewMatrix: new Float32Array(16),
    rightEyeViewMatrix: new Float32Array(16),
  };
  writeStereoRenderViews(new THREE.Matrix4().makeTranslation(4, 2, 1), left, right, output);
  near(output.leftEyeViewMatrix[12], -3.97);
  near(output.rightEyeViewMatrix[12], -4.03);
  writeStereoRenderViews(new THREE.Matrix4().makeTranslation(5, 2, 1), left, right, output);
  near(output.leftEyeViewMatrix[12], -4.97);
  near(output.rightEyeViewMatrix[12], -5.03);
});
Deno.test("tracked-local transforms resolve repeatedly without compounding tracking", () => {
  const root = new THREE.Group();
  root.userData.renderTrackingAnchor = "head";
  root.position.x = 10;
  const mesh = new THREE.Mesh();
  mesh.position.x = 2;
  root.add(mesh);
  root.updateMatrixWorld(true);
  const item = {
    worldMatrix: new Float64Array(mesh.matrixWorld.elements),
    normalMatrix: new Float64Array(9),
    renderAnchor: captureRenderAnchor(mesh, mesh.matrixWorld.elements),
  };
  const eye = { frame: { instances: [item] } };
  const payload = {
    leftEye: eye,
    rightEye: eye,
    ui: { panels: [], texts: [], images: [] },
  } as unknown as WebXRRaythreeRenderPayload;
  assert(
    resolveRenderAnchors(payload, {
      head: new THREE.Matrix4().makeTranslation(20, 0, 0).elements,
    }) === 1,
    "aliased stereo extraction resolved once",
  );
  near(item.worldMatrix[12], 22);
  resolveRenderAnchors(payload, { head: new THREE.Matrix4().makeTranslation(30, 0, 0).elements });
  near(item.worldMatrix[12], 32);
  resolveRenderAnchors(payload, {});
  near(item.worldMatrix[12], 32);
});
Deno.test("world-anchored hit cursors opt out of tracked ancestors", () => {
  const root = new THREE.Group();
  root.userData.renderTrackingAnchor = "left-ray";
  const cursor = new THREE.Mesh();
  cursor.userData.renderTrackingAnchor = "world";
  root.add(cursor);
  root.updateMatrixWorld(true);
  assert(
    captureRenderAnchor(cursor, cursor.matrixWorld.elements) === undefined,
    "world-space hit does not follow a newer ray",
  );
});
Deno.test("late tracked panel transforms move clipping planes with the panel", () => {
  const item = {
    worldMatrix: new Float32Array(new THREE.Matrix4().elements),
    renderAnchor: {
      space: "head" as const,
      localMatrix: new Float64Array(new THREE.Matrix4().elements),
    },
    clipping: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
  };
  const eye = { frame: { instances: [] } };
  const payload = {
    leftEye: eye,
    rightEye: eye,
    ui: { panels: [item], texts: [], images: [] },
  } as unknown as WebXRRaythreeRenderPayload;
  resolveRenderAnchors(payload, { head: new THREE.Matrix4().makeTranslation(3, 0, 0).elements });
  near(item.worldMatrix[12], 3);
  near(item.clipping[3], -3);
  resolveRenderAnchors(payload, { head: new THREE.Matrix4().makeTranslation(4, 0, 0).elements });
  near(item.clipping[3], -4);
});

Deno.test("tracked scene and UI transforms survive the actual process wire codec", () => {
  const matrix = new Float64Array(new THREE.Matrix4().elements);
  const anchor = { space: "left-hand", localMatrix: matrix };
  const item = { worldMatrix: matrix, normalMatrix: new Float64Array(9), renderAnchor: anchor };
  const panel = {
    worldMatrix: new Float32Array(matrix),
    renderAnchor: anchor,
    clipping: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
  };
  const eye = { frame: { instances: [item] } };
  const payload = decodeWebSocketWorkerMessage(encodeWebSocketWorkerMessage({
    leftEye: eye,
    rightEye: eye,
    ui: { panels: [panel], texts: [], images: [] },
  })) as WebXRRaythreeRenderPayload;
  // JSON also removes shared-object aliasing between the two extracted eyes.
  resolveRenderAnchors(payload, {
    "left-hand": new THREE.Matrix4().makeTranslation(3, 0, 0).elements,
  });
  for (const eye of [payload.leftEye, payload.rightEye]) {
    near(eye.frame.instances[0].worldMatrix[12], 3);
    near(eye.frame.instances[0].normalMatrix[0], 1);
  }
  near(payload.ui.panels[0].worldMatrix[12], 3);
  near(payload.ui.panels[0].clipping[3], -3);
  resolveRenderAnchors(payload, {
    "left-hand": new THREE.Matrix4().makeTranslation(4, 0, 0).elements,
  });
  near(payload.leftEye.frame.instances[0].worldMatrix[12], 4);
  near(payload.ui.panels[0].clipping[3], -4);
});

Deno.test("a held window follows the grabbing controller while the grab is live", () => {
  const window = new THREE.Group();
  window.position.set(0.2, 1.2, -1);
  const panel = new THREE.Mesh();
  panel.position.set(0, 0.1, 0);
  window.add(panel);
  window.updateMatrixWorld(true);
  let live = true;
  setRenderTrackingFollow(window, {
    space: "right-hand",
    pose: new THREE.Matrix4().makeTranslation(0.25, 1, -0.3),
    active: () => live,
  });

  const anchor = captureRenderAnchor(panel, panel.matrixWorld.elements);
  assert(anchor?.space === "right-hand", "held window is sent relative to the grabbing hand");
  const position = new THREE.Vector3().setFromMatrixPosition(
    new THREE.Matrix4().fromArray(anchor.localMatrix),
  );
  near(position.x, -0.05);
  near(position.y, 0.3);
  near(position.z, -0.7);

  live = false;
  assert(
    captureRenderAnchor(panel, panel.matrixWorld.elements) === undefined,
    "an ended grab leaves the window in the world",
  );
});

Deno.test("a released grab holds its carried items while hand-attached ones keep tracking", () => {
  const local = new Float64Array(new THREE.Matrix4().makeTranslation(0, 0, -1).elements);
  const item = (follow: boolean) => ({
    worldMatrix: new Float64Array(16),
    renderAnchor: {
      space: "right-ray" as const,
      localMatrix: local,
      ...(follow ? { follow: true as const } : {}),
    },
  });
  const carried = item(true), wrist = item(false);
  const payload = {
    leftEye: { frame: { instances: [carried, wrist] } },
    rightEye: { frame: { instances: [] } },
    ui: { panels: [], texts: [], images: [] },
  } as unknown as WebXRRaythreeRenderPayload;
  const fresh = new THREE.Matrix4().makeTranslation(0.1, 0, 0).elements;
  const frozen = new THREE.Matrix4().makeTranslation(0.05, 0, 0).elements;
  const counts: Record<string, number> = {};
  resolveRenderAnchors(payload, { "right-ray": fresh }, undefined, { "right-ray": frozen }, counts);
  near(carried.worldMatrix[12], 0.05);
  near(wrist.worldMatrix[12], 0.1);
  assert(counts["right-ray"] === 1, "only carried items count as carried");
});

Deno.test("the two-hand frame moves, turns and scales with both grab points", () => {
  const pair = {
    space: "left-hand" as const,
    points: [[0, 0, -0.1], [0, 0, -0.1]] as [number[], number[]],
  };
  const right = new THREE.Matrix4().makeTranslation(0.3, 1, -0.5);
  const left = new THREE.Matrix4().makeTranslation(-0.3, 1, -0.5);
  const frame = (r: THREE.Matrix4, l: THREE.Matrix4) =>
    followFrame({ "right-hand": r.elements, "left-hand": l.elements }, "right-hand", pair)!;
  const base = frame(right, left);
  const origin = new THREE.Vector3().setFromMatrixPosition(base);
  near(origin.x, 0);
  near(origin.z, -0.6);
  near(new THREE.Vector3().setFromMatrixScale(base).x, 0.6);

  // Carrying both hands rigidly carries the frame the same way.
  const motion = new THREE.Matrix4().makeRotationY(0.4).setPosition(0.1, 0.2, 0);
  const moved = frame(motion.clone().multiply(right), motion.clone().multiply(left));
  const expected = motion.clone().multiply(base);
  for (let i = 0; i < 16; i++) near(moved.elements[i], expected.elements[i]);

  // Pulling the hands apart scales it.
  const apart = frame(
    new THREE.Matrix4().makeTranslation(0.6, 1, -0.5),
    new THREE.Matrix4().makeTranslation(-0.6, 1, -0.5),
  );
  near(new THREE.Vector3().setFromMatrixScale(apart).x, 1.2);
});

Deno.test("world-origin render anchor re-poses UI and scene items per render frame without compounding", () => {
  const root = new THREE.Group();
  root.userData.renderTrackingAnchor = "world-origin";
  root.position.set(2, 0, -3);
  const panel = new THREE.Mesh();
  panel.position.set(0.5, 1.2, -0.4);
  root.add(panel);
  root.updateMatrixWorld(true);

  const anchor = captureRenderAnchor(panel, panel.matrixWorld.elements);
  assert(anchor?.space === "world-origin", "world-origin anchor must be captured");
  const surface = {
    surfaceId: "kb-surface",
    rootIndex: 0,
    worldMatrix: new Float32Array(panel.matrixWorld.elements),
    pixelWidth: 800,
    pixelHeight: 300,
    contentRevision: 1,
    renderAnchor: anchor,
  };
  const payload = {
    leftEye: { frame: { instances: [] } },
    rightEye: { frame: { instances: [] } },
    ui: { panels: [], texts: [], images: [], surfaces: [surface] },
  } as unknown as WebXRRaythreeRenderPayload;

  const moved = new THREE.Matrix4().makeTranslation(5, 0, -1).elements;
  resolveRenderAnchors(payload, { "world-origin": moved });
  resolveRenderAnchors(payload, { "world-origin": moved });
  near(surface.worldMatrix[12], 5.5);
  near(surface.worldMatrix[13], 1.2);
  near(surface.worldMatrix[14], -1.4);
});
