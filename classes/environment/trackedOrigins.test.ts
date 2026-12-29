import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import {
  getTrackedOriginWorldMatrix,
  isSharedInWorld,
  isTrackedOriginId,
  SPATIAL_ORIGIN_IDS,
  SPATIAL_ORIGIN_LABEL,
  WORLD_ORIGIN_ID,
} from "./trackedOrigins.ts";
import {
  createInitialSpatialGraph,
  type DisplaySpatialNode,
  setSpatialNodeSharing,
  setSpatialRootOrigin,
  type SpatialGraph,
} from "./spatialGraph.ts";
import { setWorldOriginFromHmdMatrix34 } from "../webxrShadowScene.ts";

Deno.test("world-origin is registered as a tracked spatial origin", () => {
  assert(isTrackedOriginId(WORLD_ORIGIN_ID));
  assert(SPATIAL_ORIGIN_IDS.includes(WORLD_ORIGIN_ID));
  assertEquals(SPATIAL_ORIGIN_LABEL[WORLD_ORIGIN_ID], "Game world");
});

Deno.test("getTrackedOriginWorldMatrix returns false until VRC origin is known, then copies it", () => {
  const dummyHead = new THREE.Object3D();
  const out = new THREE.Matrix4();

  assertEquals(getTrackedOriginWorldMatrix(WORLD_ORIGIN_ID, dummyHead, out), false);

  const yaw = Math.PI / 4;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  setWorldOriginFromHmdMatrix34([
    [c, 0, s, -3.5],
    [0, 1, 0, -1.2],
    [-s, 0, c, 7.8],
  ]);

  assertEquals(getTrackedOriginWorldMatrix(WORLD_ORIGIN_ID, dummyHead, out), true);
  const pos = new THREE.Vector3();
  out.decompose(pos, new THREE.Quaternion(), new THREE.Vector3());
  assertAlmostEquals(pos.x, -3.5, 1e-5);
  assertAlmostEquals(pos.y, -1.2, 1e-5);
  assertAlmostEquals(pos.z, 7.8, 1e-5);
});

Deno.test("a shared display has a place for others only when its parent is shared and in the game world", () => {
  const graph = createInitialSpatialGraph();
  const root = Object.values(graph.nodes).find((node) =>
    node.kind === "display" && node.parentId === null
  ) as DisplaySpatialNode;
  const child: DisplaySpatialNode = { ...root, id: "display-snapped", parentId: root.id };
  const group = { ...graph, nodes: { ...graph.nodes, [child.id]: child } };
  const inWorld = (g: SpatialGraph) => isSharedInWorld(g, g.nodes[child.id] as DisplaySpatialNode);

  const shared = setSpatialNodeSharing(group, child.id, { shared: true });
  assertEquals(inWorld(shared), false);
  const anchor = (g: SpatialGraph) =>
    setSpatialRootOrigin(g, child.id, WORLD_ORIGIN_ID, root.localTransform);
  assertEquals(inWorld(anchor(shared)), false);
  const bothShared = setSpatialNodeSharing(shared, root.id, { shared: true });
  assertEquals(inWorld(bothShared), false);
  assertEquals(inWorld(anchor(bothShared)), true);
  assertEquals(inWorld(anchor(group)), false);
});
