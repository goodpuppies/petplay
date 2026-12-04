import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { computeGazeFrameQuaternion, placeInFrontOfGaze } from "./gazePlacement.ts";
import {
  createInitialSpatialGraph,
  recenterSpatialRoots,
  type DisplaySpatialNode,
} from "./spatialGraph.ts";
import { stripEphemeralWindowDisplays } from "./spatialLayoutPersistence.ts";

Deno.test("placeInFrontOfGaze places panel upright ahead when standing level", () => {
  const headPos = new THREE.Vector3(0, 1.6, 0);
  const headQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 0.08, "YXZ"));
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  placeInFrontOfGaze(headPos, headQuat, 1.15, -0.05, pos, quat);

  assertAlmostEquals(pos.x, 0, 1e-4);
  assertAlmostEquals(pos.y, 1.55, 1e-4);
  assertAlmostEquals(pos.z, -1.15, 1e-4);
  // Panel +Z faces back toward the user (+Z in world), +Y stays level with world up.
  const panelUp = new THREE.Vector3(0, 1, 0).applyQuaternion(quat);
  assertAlmostEquals(panelUp.y, 1, 1e-4);
});

Deno.test("placeInFrontOfGaze places panel directly overhead when lying on back looking at ceiling", () => {
  const headPos = new THREE.Vector3(0, 0.4, 0);
  // Pitch +90° around X: head looks straight up (+Y), head's top points toward -Z.
  const headQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, 0, 0, "YXZ"));
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  placeInFrontOfGaze(headPos, headQuat, 1.15, -0.05, pos, quat);

  // Panel is ~1.15m directly above the user's face!
  assertAlmostEquals(pos.x, 0, 1e-4);
  assertAlmostEquals(pos.y, 0.4 + 1.15, 1e-4);
  // Panel +Z faces straight down toward the user (-Y).
  const panelFront = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
  assertAlmostEquals(panelFront.y, -1, 1e-4);
  // Panel +Y aligns with head's top (+Z after +90° X pitch), not collapsed by gimbal lock.
  const headUp = new THREE.Vector3(0, 1, 0).applyQuaternion(headQuat);
  const panelUp = new THREE.Vector3(0, 1, 0).applyQuaternion(quat);
  assertAlmostEquals(panelUp.dot(headUp), 1, 1e-4);
  assert(Number.isFinite(quat.x) && Number.isFinite(quat.w));
});

Deno.test("computeGazeFrameQuaternion stays level when glancing slightly down with flattenBelow", () => {
  // Looking 18° down (like checking the wrist menu): should flatten to level horizon.
  const headQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.31, 0.5, 0, "YXZ"));
  const quat = computeGazeFrameQuaternion(headQuat, { flattenBelow: 0.45 });
  const panelFront = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
  assertAlmostEquals(panelFront.y, 0, 1e-4);
});

Deno.test("recenterSpatialRoots places primary display overhead when lying on back", () => {
  const graph = createInitialSpatialGraph();
  const headQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, 0, 0, "YXZ"));
  const recentered = recenterSpatialRoots(
    graph,
    [0, 0.4, 0],
    0,
    [0, -0.08, -1.35],
    [],
    [headQuat.x, headQuat.y, headQuat.z, headQuat.w],
  );
  const primary = recentered.nodes["display-1"] as DisplaySpatialNode;
  assertAlmostEquals(primary.localTransform.position[1], 0.4 + 1.35, 1e-3);
  const primaryQuat = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(...primary.localTransform.rotation, "XYZ"),
  );
  const front = new THREE.Vector3(0, 0, 1).applyQuaternion(primaryQuat);
  assertAlmostEquals(front.y, -1, 1e-3);
});

Deno.test("stripEphemeralWindowDisplays removes window:* displays on load while keeping monitors", () => {
  const graph = createInitialSpatialGraph();
  const display = graph.nodes["display-1"] as DisplaySpatialNode;
  graph.nodes["display-1"] = { ...display, workspaceOutputId: "DP-1" };
  graph.nodes["display-2"] = {
    ...display,
    id: "display-2",
    ordinal: 2,
    workspaceOutputId: "window:0x1234",
  };
  const cleaned = stripEphemeralWindowDisplays(graph);
  assert(cleaned != null);
  assertEquals("display-1" in cleaned.nodes, true);
  assertEquals("display-2" in cleaned.nodes, false);

  // If the only display was a window:*, returns null so initial monitor layout is rebuilt.
  const onlyWindow = createInitialSpatialGraph();
  onlyWindow.nodes["display-1"] = {
    ...(onlyWindow.nodes["display-1"] as DisplaySpatialNode),
    workspaceOutputId: "window:0x5678",
  };
  assertEquals(stripEphemeralWindowDisplays(onlyWindow), null);
});
