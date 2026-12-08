import * as THREE from "three";
import { OverlayPoseDriver } from "./overlayPoseDriver.ts";
import { playspaceFrame } from "./playspaceFrame.ts";
import type * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";

function rows(m: THREE.Matrix4): OpenVR.HmdMatrix34 {
  const e = m.elements;
  return {
    m: [[e[0], e[4], e[8], e[12]], [e[1], e[5], e[9], e[13]], [e[2], e[6], e[10], e[14]]],
  } as OpenVR.HmdMatrix34;
}

Deno.test("first grab after a playspace move glides from where the display is, not the old frame", () => {
  // The display host learns the playspace anchor only on FOLLOWSTART/FOLLOWRELEASE, so a display
  // synced before a space drag is placed (raw) with one anchor and grabbed under the next.
  const before = new THREE.Matrix4().makeTranslation(1, 0, 0.5);
  const after = new THREE.Matrix4().makeRotationY(0.4).setPosition(1.3, 0, 0.2);
  const rawDisplay = before.clone().multiply(new THREE.Matrix4().makeTranslation(0, 1.5, -1));
  const rawHand = new THREE.Matrix4().makeRotationX(-0.3).setPosition(0.2, 1.1, -0.4);
  try {
    const driver = new OverlayPoseDriver("test");
    driver.setPlayspaceAnchor(Array.from(before.elements));
    driver.sync("display-1", 1n, { hmd: rows(rawDisplay), rawUniverse: true });

    driver.handleFollowStart(Array.from(after.elements));
    const toPetplay = after.clone().invert();
    const hand = toPetplay.clone().multiply(rawHand);
    const display = toPetplay.clone().multiply(rawDisplay);
    const local = rawHand.clone().invert().multiply(rawDisplay);
    driver.sync("display-1", 1n, {
      hmd: rows(local),
      deviceIndex: 3,
      smoothing: 0.5,
      deviceToPose: Array.from(new THREE.Matrix4().elements),
    });
    driver.stepCarried(performance.now(), () => hand.elements);

    const shown = driver.shownPose("display-1");
    if (!shown) throw new Error("the carry was not stepped");
    const a = new THREE.Vector3().setFromMatrixPosition(shown);
    const b = new THREE.Vector3().setFromMatrixPosition(display);
    const mm = a.distanceTo(b) * 1000;
    if (mm > 1) throw new Error(`first carried frame is ${mm.toFixed(1)} mm from the display`);
  } finally {
    playspaceFrame.setAnchor(null);
  }
});
