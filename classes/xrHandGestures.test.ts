import { assertEquals } from "@std/assert";
import { JOINT, XRHandGestureTracker } from "./xrHandGestures.ts";
import { WEBXR_HAND_JOINT_COUNT } from "./openVrHandSkeleton.ts";

/**
 * Builds a synthetic 25-joint hand matrix array with controllable curl `[0, 1]`
 * for the middle/ring/pinky fingers and controllable index-thumb tip distance.
 */
function makeSyntheticHand(options: {
  graspCurl?: number;
  indexCurl?: number;
  middleCurl?: number;
  ringCurl?: number;
  pinkyCurl?: number;
  indexPinchDist?: number;
  wristPos?: [number, number, number];
} = {}): Float32Array {
  const m = new Float32Array(WEBXR_HAND_JOINT_COUNT * 16);
  for (let i = 0; i < WEBXR_HAND_JOINT_COUNT; i++) {
    m[i * 16 + 0] = 1;
    m[i * 16 + 5] = 1;
    m[i * 16 + 10] = 1;
    m[i * 16 + 15] = 1;
  }
  const [wx, wy, wz] = options.wristPos ?? [0, 1.2, -0.4];
  const setPos = (idx: number, x: number, y: number, z: number) => {
    m[idx * 16 + 12] = wx + x;
    m[idx * 16 + 13] = wy + y;
    m[idx * 16 + 14] = wz + z;
  };

  setPos(JOINT.WRIST, 0, 0, 0);

  // Place a 5-joint finger extending along -Z, curling downward (-Y) by `curl` in [0, 1].
  const placeFinger = (baseIdx: number, xOff: number, curl: number) => {
    const mcpPos: [number, number, number] = [xOff, 0, -0.04];
    const proxPos: [number, number, number] = [xOff, 0, -0.09];
    setPos(baseIdx, ...mcpPos);
    setPos(baseIdx + 1, ...proxPos);

    const a1 = curl * 1.15;
    const a2 = a1 + curl * 1.15;
    const a3 = a2 + curl * 0.9;
    const len1 = 0.04;
    const len2 = 0.028;
    const len3 = 0.022;

    const intX = proxPos[0];
    const intY = proxPos[1] - Math.sin(a1) * len1;
    const intZ = proxPos[2] - Math.cos(a1) * len1;
    setPos(baseIdx + 2, intX, intY, intZ);

    const distX = intX;
    const distY = intY - Math.sin(a2) * len2;
    const distZ = intZ - Math.cos(a2) * len2;
    setPos(baseIdx + 3, distX, distY, distZ);

    const tipX = distX;
    const tipY = distY - Math.sin(a3) * len3;
    const tipZ = distZ - Math.cos(a3) * len3;
    setPos(baseIdx + 4, tipX, tipY, tipZ);
  };

  const graspCurl = options.graspCurl ?? 0;
  placeFinger(JOINT.INDEX_METACARPAL, -0.02, options.indexCurl ?? 0);
  placeFinger(JOINT.MIDDLE_METACARPAL, 0.0, options.middleCurl ?? graspCurl);
  placeFinger(JOINT.RING_METACARPAL, 0.02, options.ringCurl ?? graspCurl);
  placeFinger(JOINT.PINKY_METACARPAL, 0.04, options.pinkyCurl ?? graspCurl);

  // Thumb placed relative to index tip
  const pinchDist = options.indexPinchDist ?? 0.07;
  const idxTipX = m[JOINT.INDEX_TIP * 16 + 12]! - wx;
  const idxTipY = m[JOINT.INDEX_TIP * 16 + 13]! - wy;
  const idxTipZ = m[JOINT.INDEX_TIP * 16 + 14]! - wz;
  setPos(JOINT.THUMB_METACARPAL, -0.03, -0.01, -0.03);
  setPos(JOINT.THUMB_PROXIMAL, -0.04, -0.015, -0.06);
  setPos(JOINT.THUMB_DISTAL, -0.035, -0.015, -0.09);
  setPos(JOINT.THUMB_TIP, idxTipX, idxTipY - pinchDist, idxTipZ);

  return m;
}

Deno.test("snapGrab triggers when middle/ring/pinky snap closed from open", () => {
  const tracker = new XRHandGestureTracker("right");
  // Open hand for 5 frames
  for (let i = 0; i < 5; i++) {
    tracker.update(makeSyntheticHand({ graspCurl: 0.05 }), i * 14);
    assertEquals(tracker.snapshot.snapGrab.active, false);
  }
  // Rapid snap closed over ~84 ms (6 frames), then hold closed for 3 settle frames (~42 ms)
  let started = false;
  for (let i = 0; i < 6; i++) {
    const curl = 0.05 + (i + 1) * (0.85 / 6);
    tracker.update(makeSyntheticHand({ graspCurl: curl }), (5 + i) * 14);
    if (tracker.snapshot.snapGrab.justStarted) started = true;
  }
  for (let i = 0; i < 3; i++) {
    tracker.update(makeSyntheticHand({ graspCurl: 0.9 }), (11 + i) * 14);
    if (tracker.snapshot.snapGrab.justStarted) started = true;
  }
  assertEquals(started, true);
  assertEquals(tracker.snapshot.snapGrab.active, true);

  // Holds through gentle relaxation (hysteresis)
  tracker.update(makeSyntheticHand({ graspCurl: 0.78 }), 200);
  tracker.update(makeSyntheticHand({ graspCurl: 0.68 }), 300);
  tracker.update(makeSyntheticHand({ graspCurl: 0.55 }), 420);
  assertEquals(tracker.snapshot.snapGrab.active, true);

  // Releases when fingers open
  tracker.update(makeSyntheticHand({ graspCurl: 0.1 }), 480);
  assertEquals(tracker.snapshot.snapGrab.active, false);
  assertEquals(tracker.snapshot.snapGrab.justEnded, true);
});

Deno.test("snapGrab does NOT trigger on an already-closed resting hand", () => {
  const tracker = new XRHandGestureTracker("left");
  for (let i = 0; i < 15; i++) {
    tracker.update(makeSyntheticHand({ graspCurl: 0.85 }), i * 14);
    assertEquals(tracker.snapshot.snapGrab.active, false);
  }
});

Deno.test("snapGrab does NOT trigger on a very slow drift closed", () => {
  const tracker = new XRHandGestureTracker("right");
  // Slowly drift from 0.0 to 0.9 over 1.5 seconds (0.6 /s < snapMinVelocity 1.4 /s)
  for (let i = 0; i <= 100; i++) {
    tracker.update(makeSyntheticHand({ graspCurl: (i / 100) * 0.9 }), i * 15);
    assertEquals(tracker.snapshot.snapGrab.active, false);
  }
});

Deno.test("snapGrab does NOT trigger while hand is rapidly moving into a pointing pose", () => {
  const tracker = new XRHandGestureTracker("right");
  // Hand continuously moving at 1.0 m/s upward while curling middle/ring/pinky
  for (let i = 0; i < 20; i++) {
    const t = i * 14;
    const wy = 1.0 + (t / 1000) * 1.0; // 1.0 m/s > snapMaxWristSpeed (0.45 m/s)
    const curl = i < 10 ? 0.05 : Math.min(0.9, 0.05 + (i - 9) * 0.22);
    tracker.update(makeSyntheticHand({ graspCurl: curl, wristPos: [0, wy, -0.4] }), t);
    assertEquals(tracker.snapshot.snapGrab.active, false);
  }
});

Deno.test("snapGrab does NOT trigger on staggered/unsynchronized finger-gun transition", () => {
  const tracker = new XRHandGestureTracker("right");
  // Ring & pinky already curled while middle stays open, then middle curls late
  for (let i = 0; i < 8; i++) {
    tracker.update(
      makeSyntheticHand({ middleCurl: 0.05, ringCurl: 0.55, pinkyCurl: 0.65 }),
      i * 14,
    );
    assertEquals(tracker.snapshot.snapGrab.active, false);
  }
  for (let i = 0; i < 8; i++) {
    const mid = Math.min(0.85, 0.05 + (i + 1) * 0.16);
    tracker.update(
      makeSyntheticHand({ middleCurl: mid, ringCurl: 0.72, pinkyCurl: 0.78 }),
      (8 + i) * 14,
    );
    assertEquals(tracker.snapshot.snapGrab.active, false);
  }
});

Deno.test("snapGrab does NOT trigger on a transient curl spike that immediately reopens", () => {
  const tracker = new XRHandGestureTracker("right");
  for (let i = 0; i < 6; i++) {
    tracker.update(makeSyntheticHand({ graspCurl: 0.05 }), i * 14);
  }
  // Single-frame spike to 0.85 then immediately back open (fails snapSettleMs)
  tracker.update(makeSyntheticHand({ graspCurl: 0.45 }), 6 * 14);
  tracker.update(makeSyntheticHand({ graspCurl: 0.85 }), 7 * 14);
  assertEquals(tracker.snapshot.snapGrab.active, false);
  tracker.update(makeSyntheticHand({ graspCurl: 0.25 }), 8 * 14);
  tracker.update(makeSyntheticHand({ graspCurl: 0.10 }), 9 * 14);
  assertEquals(tracker.snapshot.snapGrab.active, false);
});

Deno.test("bimanual coupling lets both hands snapGrab in unison even while moving", () => {
  const left = new XRHandGestureTracker("left");
  const right = new XRHandGestureTracker("right");
  // Both hands moving at 0.75 m/s (single hand would be rejected by handStability)
  // while snapping middle/ring/pinky closed synchronously together
  for (let i = 0; i < 16; i++) {
    const t = i * 14;
    const xOff = (t / 1000) * 0.75;
    const curl = i < 6 ? 0.05 : Math.min(0.92, 0.05 + (i - 5) * 0.22);
    left.update(makeSyntheticHand({ graspCurl: curl, wristPos: [-0.15 - xOff, 1.2, -0.4] }), t, null, right);
    right.update(makeSyntheticHand({ graspCurl: curl, wristPos: [0.15 + xOff, 1.2, -0.4] }), t, null, left);
  }
  assertEquals(left.snapshot.snapGrab.active, true);
  assertEquals(right.snapshot.snapGrab.active, true);
});

Deno.test("indexPinch tracks approaching, engage, and hysteresis release", () => {
  const tracker = new XRHandGestureTracker("right");
  tracker.update(makeSyntheticHand({ indexPinchDist: 0.08 }), 0);
  assertEquals(tracker.snapshot.indexPinch.active, false);

  tracker.update(makeSyntheticHand({ indexPinchDist: 0.045 }), 40);
  assertEquals(tracker.snapshot.indexPinchApproaching, true);
  assertEquals(tracker.snapshot.indexPinch.active, false);

  tracker.update(makeSyntheticHand({ indexPinchDist: 0.018 }), 80);
  assertEquals(tracker.snapshot.indexPinch.active, true);
  assertEquals(tracker.snapshot.indexPinch.justStarted, true);

  // Still held at 0.032 m (between close 0.027 and release 0.041)
  tracker.update(makeSyntheticHand({ indexPinchDist: 0.032 }), 120);
  assertEquals(tracker.snapshot.indexPinch.active, true);

  // Releases at 0.055 m
  tracker.update(makeSyntheticHand({ indexPinchDist: 0.055 }), 160);
  assertEquals(tracker.snapshot.indexPinch.active, false);
  assertEquals(tracker.snapshot.indexPinch.justEnded, true);
});

Deno.test("near-target evidence supports a moving snap but never replaces finger intent", () => {
  const near = new XRHandGestureTracker("right");
  const far = new XRHandGestureTracker("right");
  const resting = new XRHandGestureTracker("right");
  const slow = new XRHandGestureTracker("right");
  let nearStarted = false;
  for (let i = 0; i < 30; i++) {
    const t = i * 14;
    const wristPos: [number, number, number] = [t / 1000, 1.2, -0.4];
    const curl = i < 10 ? 0.05 : Math.min(0.92, 0.05 + (i - 9) * 0.22);
    const hand = makeSyntheticHand({ graspCurl: curl, wristPos });
    near.update(hand, t, null, null, 1);
    far.update(hand, t);
    resting.update(makeSyntheticHand({ graspCurl: 0.9, wristPos }), t, null, null, 1);
    slow.update(makeSyntheticHand({ graspCurl: i * 0.02, wristPos }), t, null, null, 1);
    nearStarted ||= near.snapshot.snapGrab.justStarted;
    assertEquals(far.snapshot.snapGrab.active, false);
    assertEquals(resting.snapshot.snapGrab.active, false);
    assertEquals(slow.snapshot.snapGrab.active, false);
  }
  assertEquals(nearStarted, true);
  assertEquals(near.snapshot.snapGrabSignals.proximity, 1);
  assertEquals(far.snapshot.snapGrabSignals.proximity, 0);
});


Deno.test("poke confidence remains high for extended index and settled closed grab fingers", () => {
  const tracker = new XRHandGestureTracker("right");
  for (let i = 0; i < 30; i++) {
    tracker.update(makeSyntheticHand({ graspCurl: 0.9, indexCurl: 0.05 }), i * 14);
    assertEquals(tracker.snapshot.pokeConfidence > 0.95, true);
    assertEquals(tracker.snapshot.snapGrab.active, false);
  }
});

Deno.test("coordinated closing suppresses poke before a moving grab can fully engage", () => {
  const tracker = new XRHandGestureTracker("right");
  for (let i = 0; i < 8; i++) {
    tracker.update(makeSyntheticHand({ graspCurl: 0.05 }), i * 14);
  }
  let suppressedBeforeGrab = false;
  for (let i = 0; i < 6; i++) {
    const t = (8 + i) * 14;
    tracker.update(makeSyntheticHand({
      graspCurl: Math.min(0.9, 0.05 + (i + 1) * 0.18),
      wristPos: [t / 1000, 1.2, -0.4],
    }), t);
    suppressedBeforeGrab ||= !tracker.snapshot.snapGrab.active && tracker.snapshot.pokeConfidence < 0.5;
  }
  assertEquals(suppressedBeforeGrab, true);
});

Deno.test("folded index suppresses poke without needing a recognized grab", () => {
  const tracker = new XRHandGestureTracker("right");
  tracker.update(makeSyntheticHand({ graspCurl: 0.9, indexCurl: 0.9 }), 0);
  assertEquals(tracker.snapshot.snapGrab.active, false);
  assertEquals(tracker.snapshot.pokeConfidence < 0.05, true);
  tracker.reset();
  assertEquals(tracker.snapshot.pokeConfidence, 0);
});

Deno.test("approach evidence distinguishes sustained sideways motion from finger-first pokes", () => {
  const forward = new XRHandGestureTracker("right");
  const sideways = new XRHandGestureTracker("right");
  const still = new XRHandGestureTracker("right");
  for (let i = 0; i < 30; i++) {
    const t = i * 14;
    const travel = t / 1000 * 0.3;
    const pose = { graspCurl: 0.9, indexCurl: 0.05 };
    forward.update(makeSyntheticHand({ ...pose, wristPos: [0, 1.2, -0.4 - travel] }), t);
    sideways.update(makeSyntheticHand({ ...pose, wristPos: [travel, 1.2, -0.4] }), t);
    still.update(makeSyntheticHand(pose), t);
  }
  assertEquals(forward.snapshot.pokeSidewaysApproach < 0.05, true);
  assertEquals(sideways.snapshot.pokeSidewaysApproach > 0.95, true);
  assertEquals(still.snapshot.pokeSidewaysApproach, 0);
  // Orientation is weak evidence: a sideways poke is not vetoed by this signal alone.
  assertEquals(sideways.snapshot.pokeConfidence > 0.5, true);
  assertEquals(sideways.snapshot.pokeConfidence < forward.snapshot.pokeConfidence, true);
});

Deno.test("approach accumulation is stable across frame rates and resets after a tracking gap", () => {
  const scores = [14, 8].map((interval) => {
    const tracker = new XRHandGestureTracker("left");
    for (let t = 0; t <= 420; t += interval) {
      tracker.update(makeSyntheticHand({ graspCurl: 0.9, wristPos: [t * 0.0003, 1.2, -0.4] }), t);
    }
    const score = tracker.snapshot.pokeSidewaysApproach;
    tracker.update(makeSyntheticHand({ graspCurl: 0.9 }), 1000);
    assertEquals(tracker.snapshot.pokeSidewaysApproach, 0);
    tracker.reset();
    assertEquals(tracker.snapshot.pokeSidewaysApproach, 0);
    return score;
  });
  assertEquals(Math.abs(scores[0]! - scores[1]!) < 0.02, true);
});

Deno.test("finger-first withdrawal does not become sideways grab evidence", () => {
  const tracker = new XRHandGestureTracker("left");
  for (let i = 0; i < 30; i++) {
    tracker.update(makeSyntheticHand({
      graspCurl: 0.9, indexCurl: 0.05, wristPos: [0, 1.2, -0.4 + i * 0.004],
    }), i * 14);
  }
  assertEquals(tracker.snapshot.pokeSidewaysApproach < 0.05, true);
  assertEquals(tracker.snapshot.pokeConfidence > 0.95, true);
});
