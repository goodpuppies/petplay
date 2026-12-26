import { assertAlmostEquals, assertEquals } from "@std/assert";
import {
  type Matrix34Tuple,
  rendererWorldOriginAt,
  type WorldOriginMotion,
} from "./worldOrigin.ts";
import { playspaceFrame } from "./playspaceFrame.ts";
import * as THREE from "three";

const standing: Matrix34Tuple = [[0, 0, 1, -12], [0, 1, 0, -65], [-1, 0, 0, -22]];

Deno.test("after a playspace drag the renderer puts the world where webxr does", () => {
  const zero = new THREE.Matrix4().makeRotationY(1.4).setPosition(-2.3, 0.2, -0.5);
  try {
    playspaceFrame.setAnchor(zero.elements);
    playspaceFrame.setStandingZeroPose(
      new THREE.Matrix4().makeTranslation(-0.08, -0.25, -0.26).multiply(zero).elements,
    );
    const standingToPetplay = Array.from(playspaceFrame.standingToPetplay);
    const webxr = standing.map((row) => [...row]);
    playspaceFrame.poseRowsFromStanding(webxr);

    // The renderer has the anchor and never hears of the drag itself.
    playspaceFrame.setAnchor(zero.elements);
    const motion: WorldOriginMotion = {
      t: 0,
      yawRad: Math.PI / 2,
      yawRate: 0,
      scale: 1,
      pivot: [-12, -65, -22],
      rootRH: [0, 0, 0],
      rootVelocityRH: [0, 0, 0],
    };
    for (const model of [null, motion]) {
      const rows = rendererWorldOriginAt({ standing, motion: model, standingToPetplay }, 10)!;
      rows.flat().forEach((value, i) => assertAlmostEquals(value, webxr.flat()[i]!, 1e-5));
    }
    assertEquals(standing[0][3], -12, "the origin it was given stays as it was");
  } finally {
    playspaceFrame.setAnchor(null);
  }
});

Deno.test("without a world origin there is none", () => {
  const standingToPetplay = Array.from(playspaceFrame.standingToPetplay);
  assertEquals(rendererWorldOriginAt(null, 0), null);
  assertEquals(rendererWorldOriginAt({ standing: null, motion: null, standingToPetplay }, 0), null);
});
