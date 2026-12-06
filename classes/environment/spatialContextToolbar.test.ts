import { assertAlmostEquals, assertEquals } from "@std/assert";
import {
  computeToolbarHingeAngle,
  MAX_TOOLBAR_HINGE_RAD,
} from "./spatialContextToolbar.tsx";

Deno.test("computeToolbarHingeAngle tilts above-docked menu forward toward a lower head", () => {
  // Head 0.5 m below the hinge and 1.0 m in front; menu center is 0.2 m above hinge -> dy = -0.7.
  const angle = computeToolbarHingeAngle("above", { x: 0, y: -0.5, z: 1.0 }, 0.2);
  assertAlmostEquals(angle, Math.atan2(0.7, 1.0), 1e-6);
  // Never tilts backward when head is above the menu center.
  assertEquals(computeToolbarHingeAngle("above", { x: 0, y: 1.0, z: 1.0 }, 0.2), 0);
  // Clamps at MAX_TOOLBAR_HINGE_RAD for extreme angles.
  assertAlmostEquals(
    computeToolbarHingeAngle("above", { x: 0, y: -5.0, z: 0.5 }, 0.2),
    MAX_TOOLBAR_HINGE_RAD,
    1e-6,
  );
});

Deno.test("computeToolbarHingeAngle tilts below-docked menu forward toward a higher head", () => {
  const angle = computeToolbarHingeAngle("below", { x: 0, y: 0.5, z: 1.0 }, 0.2);
  assertAlmostEquals(angle, -Math.atan2(0.7, 1.0), 1e-6);
  assertEquals(computeToolbarHingeAngle("below", { x: 0, y: -1.0, z: 1.0 }, 0.2), 0);
});

Deno.test("computeToolbarHingeAngle tilts side-docked menus inward toward the viewer", () => {
  const leftAngle = computeToolbarHingeAngle("left", { x: 0.5, y: 0, z: 1.0 }, 0.2);
  assertAlmostEquals(leftAngle, Math.atan2(0.7, 1.0), 1e-6);
  const rightAngle = computeToolbarHingeAngle("right", { x: -0.5, y: 0, z: 1.0 }, 0.2);
  assertAlmostEquals(rightAngle, -Math.atan2(0.7, 1.0), 1e-6);
  // Returns 0 when head is behind the display plane.
  assertEquals(computeToolbarHingeAngle("above", { x: 0, y: -0.5, z: -0.5 }, 0.2), 0);
});
