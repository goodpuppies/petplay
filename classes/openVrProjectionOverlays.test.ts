import { assertAlmostEquals, assertEquals } from "@std/assert";
import { ProjectionOverlaySpace, writeProjectionTangents } from "./openVrProjectionOverlays.ts";

// Valve's documented ComposeProjection convention, where raw "top" is the -Y edge.
function projectionFromRaw(left: number, right: number, top: number, bottom: number) {
  const p = new Float32Array(16);
  p[0] = 2 / (right - left);
  p[5] = 2 / (bottom - top);
  p[8] = (right + left) / (right - left);
  p[9] = (bottom + top) / (bottom - top);
  p[10] = -1; p[11] = -1; p[14] = -0.05;
  return p;
}

Deno.test("projection overlay tangents preserve asymmetric Quest frusta in both eyes", () => {
  for (const [left, right] of [[-1.376381755, 0.839099526], [-0.839099526, 1.376381755]]) {
    const expected = [left!, right!, -1.428147912, 0.965688825];
    const matrix = projectionFromRaw(...expected as [number, number, number, number]);
    const result = writeProjectionTangents(matrix, true, new Float32Array(4));
    for (let i = 0; i < 4; i++) assertAlmostEquals(result[i]!, expected[i]!, 1e-6);
    const reconstructed = projectionFromRaw(...Array.from(result) as [number, number, number, number]);
    for (const i of [0, 5, 8, 9]) assertAlmostEquals(reconstructed[i]!, matrix[i]!, 1e-6);
  }
});

Deno.test("symmetric projection calibration is unchanged", () => {
  const matrix = projectionFromRaw(-1.4, 1.4, -1.4, 1.4);
  const result = writeProjectionTangents(matrix, true, new Float32Array(4));
  for (let i = 0; i < 4; i++) assertAlmostEquals(result[i]!, i % 2 ? 1.4 : -1.4, 1e-6);
});

Deno.test("GL top/bottom convention retains the positive-Y top edge", () => {
  const matrix = projectionFromRaw(-1.3, 0.9, -1.4, 0.95);
  const result = writeProjectionTangents(matrix, false, new Float32Array(4));
  assertAlmostEquals(result[2]!, 0.95, 1e-6);
  assertAlmostEquals(result[3]!, -1.4, 1e-6);
});


// A nontrivial initial chaperone transform reproduces the Quest's raw-vs-Standing offset.
import { identity, invertRigid, multiply, playspaceFrame, rowsFromColumnMajor } from "./playspaceFrame.ts";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";

function pose(yaw: number, x: number, y: number, z: number) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1]);
}
function assertView(actual: Float32Array, expected: Float32Array) {
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) {
    assertAlmostEquals(actual[r * 4 + c]!, expected[c * 4 + r]!, 1e-5);
  }
}

Deno.test("projection uses Standing tags while retaining the nonidentity raw tracking anchor", () => {
  const anchor = pose(0.4, -2, 0, -1);
  playspaceFrame.setAnchor(anchor);
  try {
    const view = invertRigid(pose(-0.2, 0.3, 1.6, -0.5));
    const space = new ProjectionOverlaySpace(() => ({ m: rowsFromColumnMajor(invertRigid(anchor)) }) as OpenVR.HmdMatrix34);
    space.prepare();
    const result = new Float32Array(12);
    space.writeView(view, result);
    assertEquals(space.trackingOrigin, OpenVR.TrackingUniverseOrigin.TrackingUniverseStanding);
    assertView(result, view); // Initial Standing == PetPlay, so no additional yaw/translation.
    assertEquals(playspaceFrame.active, true);
    assertEquals(playspaceFrame.universe, OpenVR.TrackingUniverseOrigin.TrackingUniverseRawAndUncalibrated);
  } finally { playspaceFrame.setAnchor(null); }
});

Deno.test("projection conversion follows the current standing zero after a playspace move", () => {
  const anchor = pose(0.4, -2, 0, -1);
  let standingToRaw = anchor;
  let reads = 0;
  playspaceFrame.setAnchor(anchor);
  try {
    const space = new ProjectionOverlaySpace(() => {
      reads++;
      return { m: rowsFromColumnMajor(invertRigid(standingToRaw)) } as OpenVR.HmdMatrix34;
    });
    const left = invertRigid(pose(-0.2, 0.26, 1.6, -0.5));
    const right = invertRigid(pose(-0.2, 0.33, 1.6, -0.5));
    const result = new Float32Array(12);
    space.prepare();
    space.writeView(left, result);
    assertView(result, left);
    standingToRaw = pose(0.8, -1.5, 0.2, -0.7);
    space.prepare();
    const standingToPetplay = multiply(invertRigid(anchor), standingToRaw);
    space.writeView(left, result);
    assertView(result, multiply(left, standingToPetplay));
    space.writeView(right, result);
    assertView(result, multiply(right, standingToPetplay));
    assertEquals(reads, 2); // One calibration snapshot per stereo publication, not one per eye.
  } finally { playspaceFrame.setAnchor(null); }
});

Deno.test("projection conversion is unchanged when raw tracking anchoring is inactive", () => {
  playspaceFrame.setAnchor(null);
  const space = new ProjectionOverlaySpace(() => { throw Error("No raw calibration needed"); });
  space.prepare();
  const result = new Float32Array(12);
  space.writeView(identity(), result);
  assertView(result, identity());
  assertEquals(space.trackingOrigin, OpenVR.TrackingUniverseOrigin.TrackingUniverseStanding);
});
