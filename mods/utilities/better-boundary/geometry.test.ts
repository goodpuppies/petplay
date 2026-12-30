import { assertAlmostEquals, assertEquals } from "@std/assert";
import {
  computeAltitudeFactor,
  computeFloorVertexAlpha,
  computeLookDownFactor,
  computeLookUpFactor,
  computeWallVertexAlpha,
  extractPolygonFromSteamVrQuads,
  makeRectPolygon,
  pointInPolygon,
  polygonBounds,
  rotatePolygon,
  scalePolygon,
} from "./geometry.ts";
import { boundaryIsOn, boundaryOnPatch, DEFAULT_CONFIG, sanitizeConfig } from "./types.ts";

Deno.test("the boundary is off on wireless headsets until it is turned on for them", () => {
  // A config saved before the setting existed.
  const { showOnWireless: _, ...old } = DEFAULT_CONFIG;
  const config = sanitizeConfig(old);
  assertEquals(boundaryIsOn(config, false), true);
  assertEquals(boundaryIsOn(config, true), false);

  const turnedOn = { ...config, ...boundaryOnPatch(true, true) };
  assertEquals(boundaryIsOn(turnedOn, true), true);
  const turnedOff = { ...turnedOn, ...boundaryOnPatch(false, true) };
  assertEquals(boundaryIsOn(turnedOff, true), false);
  assertEquals(boundaryIsOn(turnedOff, false), true);
});

Deno.test("extractPolygonFromSteamVrQuads reconstructs a closed room-scale polygon", () => {
  // 4 wall quads forming a 2m x 3m room in arbitrary order (and one flipped).
  const makeWallQuad = (ax: number, az: number, bx: number, bz: number): number[] => [
    ax, 0, az,
    bx, 0, bz,
    bx, 2.4, bz,
    ax, 2.4, az,
  ];
  const quads = new Float32Array([
    ...makeWallQuad(-1, -1.5, 1, -1.5),
    ...makeWallQuad(1, 1.5, -1, 1.5), // out of order
    ...makeWallQuad(1, -1.5, 1, 1.5),
    ...makeWallQuad(-1, -1.5, -1, 1.5), // reversed direction
  ]);
  const poly = extractPolygonFromSteamVrQuads(quads);
  assertEquals(poly.length, 4);
  const b = polygonBounds(poly);
  assertAlmostEquals(b.width, 2.0, 1e-4);
  assertAlmostEquals(b.depth, 3.0, 1e-4);
});

Deno.test("peripheral gaze filter uses horizontal yaw only and hides center until close", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    floorEffect: "peripheral" as const,
    floorOpacity: 1.0,
    gazeFilterAngleDeg: 25,
    gazeFilterSoftnessDeg: 4,
    gazeFilterCenterOpacity: 0.0,
    gazeOverrideDistance: 0.5,
    gazeOverrideBlend: 0.1,
  };
  const headPos = { x: 0, y: 1.6, z: 0 };
  // Looking straight ahead HORIZONTALLY (pitch 0) AND tilted UP 30 deg -> both face -Z!
  const horizForward = { x: 0, y: 0, z: -1 };
  const upForward = { x: 0, y: 0.5, z: -Math.sqrt(3) / 2 };

  // Directly ahead in room yaw (-Z), far away (2m) -> filtered out regardless of pitch!
  assertAlmostEquals(
    computeFloorVertexAlpha(0, 0, -2, 0, headPos, horizForward, 2.0, 2.0, cfg, 0),
    0.0,
    1e-4,
  );
  assertAlmostEquals(
    computeFloorVertexAlpha(0, 0, -2, 0, headPos, upForward, 2.0, 2.0, cfg, 0),
    0.0,
    1e-4,
  );

  // Directly below / slightly behind HMD (under lap/knees, side=0) -> still 0 deg side-angle -> cut out!
  assertAlmostEquals(
    computeFloorVertexAlpha(0, 0, 0.1, 0, headPos, horizForward, 2.0, 2.0, cfg, 0, 0),
    0.0,
    1e-4,
  );

  // Off in the side periphery when standing in middle of room (1.2m to the right) -> fully visible!
  assertAlmostEquals(
    computeFloorVertexAlpha(1.2, 0, 0, 0, headPos, horizForward, 1.2, 1.2, cfg, 0),
    1.0,
    1e-4,
  );

  // Directly ahead in room yaw, but user is close to this floor vertex (0.2m) -> override reveals it!
  assertAlmostEquals(
    computeFloorVertexAlpha(0, 0, -2, 0, headPos, horizForward, 0.2, 0.2, cfg, 0),
    1.0,
    1e-4,
  );

  // When wallFadeDistance is tighter (0.25m) than gazeOverrideDistance (0.5m), floor must NOT
  // extend into center vision at 0.35m (before walls appear), only once within wallFadeDistance.
  const tightWallCfg = { ...cfg, wallEnabled: true, wallAlwaysShow: false, wallFadeDistance: 0.25, wallFullDistance: 0.1 };
  assertAlmostEquals(
    computeFloorVertexAlpha(0, 0, -2, 0, headPos, horizForward, 0.35, 0.35, tightWallCfg, 0),
    0.0,
    1e-4,
  );
  assertAlmostEquals(
    computeFloorVertexAlpha(0, 0, -2, 0, headPos, horizForward, 0.08, 0.08, tightWallCfg, 0),
    1.0,
    1e-4,
  );

  // When outside the playspace (closeOverrideWeight = 0), both the near edge (0.15m away) and
  // the far edge (2.2m away) stay cut out in front of gaze.
  const outsidePos = { x: 0, y: 1.2, z: 1.15 };
  assertAlmostEquals(
    computeFloorVertexAlpha(0, 0, 1.0, 0, outsidePos, horizForward, 0.15, 0.15, tightWallCfg, 0, 0),
    0.0,
    1e-4,
  );
  assertAlmostEquals(
    computeFloorVertexAlpha(0, 0, -1.0, 0, outsidePos, horizForward, 0.15, 2.15, tightWallCfg, 0, 0),
    0.0,
    1e-4,
  );
  const rect = makeRectPolygon(2, 2);
  assertEquals(pointInPolygon(0, 0, rect), true);
  assertEquals(pointInPolygon(0, 1.15, rect), false);
});

Deno.test("altitude hiding is fully hidden at threshold and fades cleanly past it", () => {
  // "below" mode: fully hidden at and below 1.1m, fades in over [1.1, 1.3]
  assertAlmostEquals(computeAltitudeFactor(0.9, true, "below", 1.1, 0.2), 0.0, 1e-4);
  assertAlmostEquals(computeAltitudeFactor(1.1, true, "below", 1.1, 0.2), 0.0, 1e-4);
  assertAlmostEquals(computeAltitudeFactor(1.2, true, "below", 1.1, 0.2), 0.5, 1e-4);
  assertAlmostEquals(computeAltitudeFactor(1.3, true, "below", 1.1, 0.2), 1.0, 1e-4);

  // "above" mode: fully hidden at and above 1.1m, fades in over [0.9, 1.1]
  assertAlmostEquals(computeAltitudeFactor(1.3, true, "above", 1.1, 0.2), 0.0, 1e-4);
  assertAlmostEquals(computeAltitudeFactor(1.1, true, "above", 1.1, 0.2), 0.0, 1e-4);
  assertAlmostEquals(computeAltitudeFactor(1.0, true, "above", 1.1, 0.2), 0.5, 1e-4);
  assertAlmostEquals(computeAltitudeFactor(0.9, true, "above", 1.1, 0.2), 1.0, 1e-4);

  // Disabled always returns 1
  assertAlmostEquals(computeAltitudeFactor(0.5, false, "below", 1.1, 0.2), 1.0, 1e-4);
});

Deno.test("wall proximity triggers all walls by default and local hotspot when configured", () => {
  const cfgAll = {
    ...DEFAULT_CONFIG,
    wallEnabled: true,
    wallAlwaysShow: false,
    wallTriggerMode: "all" as const,
    wallFadeDistance: 0.8,
    wallFullDistance: 0.2,
    wallOpacity: 0.8,
  };
  // Far from any boundary -> hidden
  assertAlmostEquals(
    computeWallVertexAlpha(-1, 1, 0, 0.4, 1.2, [{ x: 0, y: 1.5, z: 0 }], cfgAll),
    0.0,
    1e-4,
  );
  // Near one edge (minBoundaryDist = 0.15), even a vertex on the opposite wall lights up!
  assertAlmostEquals(
    computeWallVertexAlpha(-1, 1, 0, 0.4, 0.15, [{ x: 0.85, y: 1.5, z: 0 }], cfgAll),
    0.8,
    1e-4,
  );

  // In local mode, only vertices close to the hand/head light up
  const cfgLocal = { ...cfgAll, wallTriggerMode: "local" as const };
  assertAlmostEquals(
    computeWallVertexAlpha(-1, 1, 0, 0.4, 0.15, [{ x: 0.85, y: 1.5, z: 0 }], cfgLocal),
    0.0,
    1e-4,
  );
  assertAlmostEquals(
    computeWallVertexAlpha(1, 1.5, 0, 0.4, 0.15, [{ x: 0.85, y: 1.5, z: 0 }], cfgLocal),
    0.8,
    1e-4,
  );
});

Deno.test("scalePolygon and rotatePolygon preserve centroid and dimensions", () => {
  const rect = makeRectPolygon(2, 2);
  const scaled = scalePolygon(rect, 1.5, 0.5);
  const b = polygonBounds(scaled);
  assertAlmostEquals(b.width, 3.0, 1e-4);
  assertAlmostEquals(b.depth, 1.0, 1e-4);

  const rotated = rotatePolygon(rect, Math.PI / 2);
  const rb = polygonBounds(rotated);
  assertAlmostEquals(rb.width, 2.0, 1e-4);
  assertAlmostEquals(rb.depth, 2.0, 1e-4);
});

Deno.test("computeLookDownFactor activates smoothly when pitching gaze toward the floor", () => {
  // Looking horizontally -> 0
  assertAlmostEquals(computeLookDownFactor({ x: 0, y: 0, z: -1 }, true, 52, 12), 0.0, 1e-4);
  // Looking straight down -> 1
  assertAlmostEquals(computeLookDownFactor({ x: 0, y: -1, z: 0 }, true, 52, 12), 1.0, 1e-4);
  // Exactly at threshold (52 deg down) -> 0.5
  const rad = (52 * Math.PI) / 180;
  assertAlmostEquals(
    computeLookDownFactor({ x: 0, y: -Math.sin(rad), z: -Math.cos(rad) }, true, 52, 12),
    0.5,
    1e-4,
  );
  // Disabled -> always 0
  assertAlmostEquals(computeLookDownFactor({ x: 0, y: -1, z: 0 }, false, 52, 12), 0.0, 1e-4);
});

Deno.test("computeLookUpFactor activates smoothly when pitching gaze toward the ceiling", () => {
  assertAlmostEquals(computeLookUpFactor({ x: 0, y: 0, z: -1 }, true, 52, 12), 0.0, 1e-4);
  assertAlmostEquals(computeLookUpFactor({ x: 0, y: -1, z: 0 }, true, 52, 12), 0.0, 1e-4);
  assertAlmostEquals(computeLookUpFactor({ x: 0, y: 1, z: 0 }, true, 52, 12), 1.0, 1e-4);
  const rad = (52 * Math.PI) / 180;
  assertAlmostEquals(
    computeLookUpFactor({ x: 0, y: Math.sin(rad), z: -Math.cos(rad) }, true, 52, 12),
    0.5,
    1e-4,
  );
  assertAlmostEquals(computeLookUpFactor({ x: 0, y: 1, z: 0 }, false, 52, 12), 0.0, 1e-4);
});
