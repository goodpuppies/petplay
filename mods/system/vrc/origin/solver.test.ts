import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import type { Vec3, VrcOriginWorldPose } from "./codec.ts";
import {
  angleDiffRad,
  evaluateWorldOriginMotion,
  hmdYawRightHandedRad,
  type Matrix34Tuple,
  transformToHmdMatrix34,
  type WorldToStandingTransform,
} from "../../../../classes/worldOrigin.ts";
import {
  computeWorldOriginTranslation,
  standingPointToUnityWorld,
  unityWorldPointToStanding,
  VrcOriginRoomLock,
  VrcOriginSolver,
  VrcRootPredictor,
} from "./solver.ts";

/** Builds an OpenVR Standing HMD matrix at `pos` with right-handed yaw `yawRH` (CCW from -Z). */
function makeHmdMatrix(pos: Vec3, yawRH: number): Matrix34Tuple {
  const c = Math.cos(yawRH);
  const s = Math.sin(yawRH);
  return [
    [c, 0, s, pos[0]],
    [0, 1, 0, pos[1]],
    [-s, 0, c, pos[2]],
  ];
}

function makeWorldPose(position: Vec3, yawRad: number): VrcOriginWorldPose {
  return { source: "petplay-origin", position, yawRad };
}

function assertVec3AlmostEquals(actual: Vec3, expected: Vec3, eps = 1e-5, msg = ""): void {
  assertAlmostEquals(actual[0], expected[0], eps, `${msg} [x]`);
  assertAlmostEquals(actual[1], expected[1], eps, `${msg} [y]`);
  assertAlmostEquals(actual[2], expected[2], eps, `${msg} [z]`);
}

Deno.test("hmdYawRightHandedRad extracts exact CCW yaw from OpenVR HMD matrices", () => {
  for (const deg of [-170, -90, -45, 0, 30, 90, 135, 179]) {
    const rad = (deg * Math.PI) / 180;
    assertAlmostEquals(hmdYawRightHandedRad(makeHmdMatrix([1, 1.6, -2], rad)), rad, 1e-6);
  }
});

Deno.test("unityWorldPointToStanding and standingPointToUnityWorld round-trip exactly", () => {
  const transform: WorldToStandingTransform = {
    yawRad: 0.73,
    scale: 1.25,
    translation: [-4.2, -1.8, 9.5],
  };
  const points: Vec3[] = [
    [0, 0, 0],
    [12.3, 4.5, -6.7],
    [-100, 2.1, 42.8],
  ];
  for (const pt of points) {
    const standing = unityWorldPointToStanding(transform, pt);
    const back = standingPointToUnityWorld(transform, standing);
    assertVec3AlmostEquals(back, pt, 1e-5);
  }
});

Deno.test("world origin signs: avatar at Unity (+5, +2, +10) facing +Z puts world origin at Standing (-5, -2, +10)", () => {
  const solver = new VrcOriginSolver();
  const res = solver.update(
    makeWorldPose([5, 2, 10], 0),
    makeHmdMatrix([0, 1.6, 0], 0),
  );
  assertAlmostEquals(res.transform.yawRad, 0, 1e-6);
  assertVec3AlmostEquals(res.transform.translation, [-5, -2, 10], 1e-6);
  // Avatar's own world position maps to Standing (0, 0, 0) (feet under HMD).
  assertVec3AlmostEquals(unityWorldPointToStanding(res.transform, [5, 2, 10]), [0, 0, 0], 1e-6);
  // World origin (0, 0, 0) maps to Standing (-5, -2, +10).
  assertVec3AlmostEquals(unityWorldPointToStanding(res.transform, [0, 0, 0]), [-5, -2, 10], 1e-6);
});

Deno.test("room-scale walking keeps VRChat world origin invariant at arbitrary playspace yaw", () => {
  // Playspace rotated +56.8 deg (like our live VRChat capture).
  const trueYaw = (56.8 * Math.PI) / 180;
  const trueOriginInStanding: Vec3 = [-3.4, -1.2, 8.7];
  const trueTransform: WorldToStandingTransform = {
    yawRad: trueYaw,
    scale: 1,
    translation: trueOriginInStanding,
  };

  const solver = new VrcOriginSolver();
  const hmdSteps: Array<{ pos: Vec3; hmdYaw: number }> = [
    { pos: [0, 1.6, 0], hmdYaw: 0 },
    { pos: [0.6, 1.6, -0.4], hmdYaw: 0 },
    { pos: [-0.8, 1.55, 0.9], hmdYaw: 0.3 },
    { pos: [1.1, 1.62, 0.2], hmdYaw: -0.4 },
  ];

  for (const step of hmdSteps) {
    // Ground-truth avatar root in Unity world space is Standing (hmdX, 0, hmdZ) mapped to Unity world.
    const avatarWorldPos = standingPointToUnityWorld(trueTransform, [step.pos[0], 0, step.pos[2]]);
    const avatarWorldYaw = trueYaw - step.hmdYaw;
    const res = solver.update(
      makeWorldPose(avatarWorldPos, avatarWorldYaw),
      makeHmdMatrix(step.pos, step.hmdYaw),
    );
    assertAlmostEquals(angleDiffRad(res.transform.yawRad, trueYaw), 0, 1e-5);
    assertVec3AlmostEquals(res.transform.translation, trueOriginInStanding, 1e-5);
  }
});

Deno.test("hold model: head-only look-around does not drift playspace yaw, and body catch-up keeps it locked", () => {
  const trueYaw = 0.5;
  const solver = new VrcOriginSolver({ yawModel: "hold" });

  // Initial aligned state.
  let res = solver.update(makeWorldPose([1, 0, 2], trueYaw), makeHmdMatrix([0, 1.6, 0], 0));
  assertAlmostEquals(res.transform.yawRad, trueYaw, 1e-6);

  // Case 1: Turn head 30 deg left without body rotating (avatar root yaw unchanged).
  const head30 = (30 * Math.PI) / 180;
  res = solver.update(makeWorldPose([1, 0, 2], trueYaw), makeHmdMatrix([0, 1.6, 0], head30));
  assertAlmostEquals(res.transform.yawRad, trueYaw, 1e-6);

  // Case 4: Body catches up 30 deg left (Unity yaw decreases by 30 deg -> rawYaw returns to trueYaw).
  res = solver.update(
    makeWorldPose([1, 0, 2], trueYaw - head30),
    makeHmdMatrix([0, 1.6, 0], head30),
  );
  assertAlmostEquals(res.transform.yawRad, trueYaw, 1e-6);
});

Deno.test("hold model: joystick snap-turn and smooth-turn update playspace yaw accurately even with head offset", () => {
  const trueYaw = 0.2;
  const solver = new VrcOriginSolver({ yawModel: "hold" });

  // Start aligned.
  solver.update(makeWorldPose([0, 0, 0], trueYaw), makeHmdMatrix([0, 1.6, 0], 0));

  // Look 20 deg left with head only (avatar yaw stays at trueYaw).
  const head20 = (20 * Math.PI) / 180;
  let res = solver.update(makeWorldPose([0, 0, 0], trueYaw), makeHmdMatrix([0, 1.6, 0], head20));
  assertAlmostEquals(res.transform.yawRad, trueYaw, 1e-6);

  // Now snap-turn 45 deg right with joystick (Unity yaw increases by +45 deg, HMD yaw unchanged).
  const snap45 = (45 * Math.PI) / 180;
  res = solver.update(
    makeWorldPose([0, 0, 0], trueYaw + snap45),
    makeHmdMatrix([0, 1.6, 0], head20),
  );
  assertAlmostEquals(angleDiffRad(res.transform.yawRad, trueYaw + snap45), 0, 1e-6);

  // Smooth-turn another 10 deg right in 5 steps of 2 deg.
  const step2 = (2 * Math.PI) / 180;
  for (let i = 1; i <= 5; i++) {
    res = solver.update(
      makeWorldPose([0, 0, 0], trueYaw + snap45 + i * step2),
      makeHmdMatrix([0, 1.6, 0], head20),
    );
  }
  assertAlmostEquals(angleDiffRad(res.transform.yawRad, trueYaw + snap45 + 5 * step2), 0, 1e-6);
});

Deno.test("transformToHmdMatrix34 matches unityWorldPointToStanding", () => {
  const transform: WorldToStandingTransform = {
    yawRad: -1.1,
    scale: 1,
    translation: computeWorldOriginTranslation([3, 1, -4], [0.5, 1.6, -0.2], -1.1, 1),
  };
  const m = transformToHmdMatrix34(transform);
  const pUnity: Vec3 = [7, 2.5, 11];
  const pRH: Vec3 = [pUnity[0], pUnity[1], -pUnity[2]];
  const viaMatrix: Vec3 = [
    m[0][0] * pRH[0] + m[0][1] * pRH[1] + m[0][2] * pRH[2] + m[0][3],
    m[1][0] * pRH[0] + m[1][1] * pRH[1] + m[1][2] * pRH[2] + m[1][3],
    m[2][0] * pRH[0] + m[2][1] * pRH[1] + m[2][2] * pRH[2] + m[2][3],
  ];
  assertVec3AlmostEquals(viaMatrix, unityWorldPointToStanding(transform, pUnity), 1e-6);
});

Deno.test("publish threshold suppresses sub-millimeter no-op updates", () => {
  const solver = new VrcOriginSolver();
  const r1 = solver.update(makeWorldPose([1, 2, 3], 0.5), makeHmdMatrix([0, 1.6, 0], 0));
  assertEquals(r1.changed, true);
  const r2 = solver.update(makeWorldPose([1.0001, 2, 3], 0.5), makeHmdMatrix([0, 1.6, 0], 0));
  assertEquals(r2.changed, false);
  const r3 = solver.update(makeWorldPose([1.01, 2, 3], 0.5), makeHmdMatrix([0, 1.6, 0], 0));
  assertEquals(r3.changed, true);
  assert(r3.matrix[0][3] !== r1.matrix[0][3]);
});

/** Feeds solver + lock one sample, like `mods/system/vrc/worldOrigin.ts` does. */
function lockStep(
  solver: VrcOriginSolver,
  lock: VrcOriginRoomLock,
  world: VrcOriginWorldPose,
  hmdPos: Vec3,
  hmdYaw: number,
  hmdSpeed: number,
  now: number,
  stickTurning = false,
) {
  const raw = solver.update(world, makeHmdMatrix(hmdPos, hmdYaw), stickTurning, now);
  return lock.update(raw.transform, world, hmdPos, hmdSpeed, now);
}

Deno.test("hold model: room lock: head motion against a stale avatar root leaves the output frozen", () => {
  const solver = new VrcOriginSolver({ yawModel: "hold" });
  const lock = new VrcOriginRoomLock();
  const world = makeWorldPose([12, 0.6, -22], 0.1);
  let t = 0;
  let res = lockStep(solver, lock, world, [0, 1.6, 0], 0, 0, t);
  for (; t <= 400; t += 16) res = lockStep(solver, lock, world, [0, 1.6, 0], 0, 0, t);
  assertEquals(res.mode, "locked");
  const lockedTranslation = [...res.transform.translation] as Vec3;

  // Lean and turn the head; the avatar root (OSC, ~8 Hz) lags and sits under the neck.
  for (let i = 0; i < 60; i++, t += 16) {
    const sway = 0.08 * Math.sin(i / 6);
    res = lockStep(solver, lock, world, [sway, 1.6, sway / 2], 0.3 * Math.sin(i / 9), 0.4, t);
    assertEquals(res.mode, "locked");
    assertEquals(res.changed, false);
  }
  assertVec3AlmostEquals(res.transform.translation, lockedTranslation, 0);
});

Deno.test("room lock: joystick walking breaks the lock, follows, then re-locks where it stopped", () => {
  const solver = new VrcOriginSolver();
  const lock = new VrcOriginRoomLock();
  const hmd: Vec3 = [0.3, 1.6, -0.2];
  let t = 0;
  let res = lockStep(solver, lock, makeWorldPose([0, 0, 0], 0), hmd, 0, 0, t);
  for (; t <= 400; t += 16) res = lockStep(solver, lock, makeWorldPose([0, 0, 0], 0), hmd, 0, 0, t);
  assertEquals(res.mode, "locked");

  // Walk 2 m along Unity +Z at 3 m/s with the stick; the head stays put in the room.
  let z = 0;
  let sawMoving = false;
  for (; z < 2; t += 16) {
    z = Math.min(2, z + 0.048);
    res = lockStep(solver, lock, makeWorldPose([0, 0, z], 0), hmd, 0, 0, t);
    sawMoving ||= res.mode === "moving";
  }
  assert(sawMoving, "walking with the stick unlocks");
  for (const end = t + 400; t <= end; t += 16) {
    res = lockStep(solver, lock, makeWorldPose([0, 0, 2], 0), hmd, 0, 0, t);
  }
  assertEquals(res.mode, "locked");
  // The avatar root maps to the floor under the HMD again.
  assertVec3AlmostEquals(
    unityWorldPointToStanding(res.transform, [0, 0, 2]),
    [hmd[0], 0, hmd[2]],
    1e-6,
  );
});

Deno.test("room lock: a snap turn breaks the lock", () => {
  const solver = new VrcOriginSolver();
  const lock = new VrcOriginRoomLock();
  let t = 0;
  let res = lockStep(solver, lock, makeWorldPose([1, 0, 1], 0.2), [0, 1.6, 0], 0, 0, t);
  for (; t <= 400; t += 16) {
    res = lockStep(solver, lock, makeWorldPose([1, 0, 1], 0.2), [0, 1.6, 0], 0, 0, t);
  }
  assertEquals(res.mode, "locked");
  // Snap turns come from the turn stick, which the predictor reports as turning.
  res = lockStep(
    solver,
    lock,
    makeWorldPose([1, 0, 1], 0.2 + Math.PI / 4),
    [0, 1.6, 0],
    0,
    0,
    t,
    true,
  );
  assertEquals(res.mode, "moving");
  assertAlmostEquals(angleDiffRad(res.transform.yawRad, 0.2 + Math.PI / 4), 0, 1e-6);
});

Deno.test("room lock: a small lasting offset with a still head breaks the lock, a moving head does not", () => {
  const make = () => {
    const solver = new VrcOriginSolver();
    const lock = new VrcOriginRoomLock();
    let t = 0;
    for (; t <= 400; t += 16) {
      lockStep(solver, lock, makeWorldPose([0, 0, 0], 0), [0, 1.6, 0], 0, 0, t);
    }
    return { solver, lock, t };
  };
  // A 0.2 m joystick nudge, then still.
  const still = make();
  let res = lockStep(
    still.solver,
    still.lock,
    makeWorldPose([0, 0, 0.2], 0),
    [0, 1.6, 0],
    0,
    0,
    still.t,
  );
  assertEquals(res.mode, "locked");
  for (let t = still.t; t <= still.t + 500; t += 16) {
    res = lockStep(
      still.solver,
      still.lock,
      makeWorldPose([0, 0, 0.2], 0),
      [0, 1.6, 0],
      0,
      0.05,
      t,
    );
  }
  assertEquals(res.mode, "moving");

  // The same offset while the head moves fast (latency, not locomotion) keeps the lock.
  const moving = make();
  for (let t = moving.t; t <= moving.t + 500; t += 16) {
    res = lockStep(
      moving.solver,
      moving.lock,
      makeWorldPose([0, 0, 0.2], 0),
      [0, 1.6, 0],
      0,
      0.8,
      t,
    );
  }
  assertEquals(res.mode, "locked");
});

Deno.test("root predictor: jittery arrivals of a steady run predict the true path, yaw-only bursts do not stall it", () => {
  const predictor = new VrcRootPredictor();
  // 4 m/s along -X in 0.16 m ticks every 40 ms; arrivals jittered ±18 ms; every third burst
  // only changes yaw (the position repeats).
  const jitter = [0, 14, -11, 18, -6, 9, -17, 3, 12, -9, 6, -14, 16, -3, 8];
  let yaw = 0.1;
  for (let i = 0; i < jitter.length; i++) {
    const tTrue = 1000 + i * 40;
    if (i % 3 === 2) {
      yaw += 0.001;
      const prev = 10 - 0.16 * (i - 1);
      predictor.add({ t: tTrue + jitter[i], pose: makeWorldPose([prev, 0, 0], yaw) });
    } else {
      predictor.add({ t: tTrue + jitter[i], pose: makeWorldPose([10 - 0.16 * i, 0, 0], yaw) });
    }
  }
  const now = 1000 + 14 * 40 + 20;
  const p = predictor.predict(now);
  assertAlmostEquals(p.pose.position[0], 10 - 4 * (now - 1000) / 1000, 0.06);
  assertAlmostEquals(p.velocity[0], -4, 0.6);
});

Deno.test("root predictor: after a stop (silence) it settles on the last sample", () => {
  const predictor = new VrcRootPredictor();
  for (let i = 0; i <= 6; i++) {
    predictor.add({ t: i * 40, pose: makeWorldPose([0.16 * i, 0, 0], 0) });
  }
  const settled = predictor.predict(6 * 40 + 1000);
  assertAlmostEquals(settled.pose.position[0], 0.96, 1e-9);
  assertEquals(settled.velocity, [0, 0, 0]);
});

Deno.test("root predictor: a snap turn is taken at once, not smeared", () => {
  const predictor = new VrcRootPredictor();
  for (let i = 0; i <= 4; i++) predictor.add({ t: i * 40, pose: makeWorldPose([0, 0, 0], 0.2) });
  predictor.add({ t: 200, pose: makeWorldPose([0, 0, 0], 0.2 + Math.PI / 4) });
  assertAlmostEquals(predictor.predict(205).pose.yawRad, 0.2 + Math.PI / 4, 1e-9);
});

Deno.test("motion model at its own time equals the solver's transform, and follows the root", () => {
  const yawRad = 0.7;
  const unityRoot: Vec3 = [3, 1, -4];
  const hmd: Vec3 = [0.4, 1.6, -0.3];
  const translation = computeWorldOriginTranslation(unityRoot, hmd, yawRad, 1);
  const motion = {
    t: 5000,
    yawRad,
    yawRate: 0,
    scale: 1,
    pivot: [hmd[0], 0, hmd[2]] as Vec3,
    rootRH: [unityRoot[0], unityRoot[1], -unityRoot[2]] as Vec3,
    rootVelocityRH: [2, 0, 0] as Vec3,
  };
  assertVec3AlmostEquals(evaluateWorldOriginMotion(motion, 5000).translation, translation, 1e-9);
  // 30 ms later the root has moved 6 cm along world +X, and still maps to the pivot.
  const later = evaluateWorldOriginMotion(motion, 5030);
  assertVec3AlmostEquals(
    unityWorldPointToStanding(later, [unityRoot[0] + 0.06, unityRoot[1], unityRoot[2]]),
    [hmd[0], 0, hmd[2]],
    1e-9,
  );
});

Deno.test("root predictor display: jittery arrivals of a constant walk show as a smooth path", () => {
  const predictor = new VrcRootPredictor();
  const jitter = [0, 14, -11, 18, -6, 9, -17, 3, 12, -9, 6, -14, 16, -3, 8, -12, 10, -5, 15, -8];
  const samples = jitter.map((j, i) => ({ t: 1000 + i * 40 + j, x: 0.04 * i })); // 1 m/s
  let k = 0;
  const shown: number[] = [];
  for (let t = 1000; t < 1000 + 19 * 40; t += 11) {
    while (k < samples.length && samples[k].t <= t) {
      predictor.add({ t: samples[k].t, pose: makeWorldPose([samples[k].x, 0, 0], 0) });
      k++;
    }
    if (k) shown.push(predictor.display(t).pose.position[0]);
  }
  // After settling in, the shown speed stays near 1 m/s (11 mm a frame): ±18 ms arrival jitter on
  // 40 ms spacing still leaves some, but no frame stands still or doubles up.
  for (let i = 30; i < shown.length; i++) {
    assertAlmostEquals(shown[i] - shown[i - 1], 0.011, 0.0045, `frame ${i}`);
  }
});

Deno.test("room lock: breaking the lock blends from the held transform instead of snapping", () => {
  const solver = new VrcOriginSolver();
  const lock = new VrcOriginRoomLock();
  const hmd: Vec3 = [0, 1.6, 0];
  let t = 0;
  let res = lockStep(solver, lock, makeWorldPose([0, 0, 0], 0), hmd, 0, 0, t);
  for (; t <= 400; t += 16) res = lockStep(solver, lock, makeWorldPose([0, 0, 0], 0), hmd, 0, 0, t);
  const held = [...res.transform.translation];
  // Locomotion starts: the root is 0.5 m off at once (as if VRChat jumped ahead).
  const raw = solver.update(makeWorldPose([0, 0, 0.5], 0), makeHmdMatrix(hmd, 0));
  res = lock.update(raw.transform, makeWorldPose([0, 0, 0.5], 0), hmd, 0, t, 1.0);
  assertEquals(res.mode, "moving");
  assert(
    Math.hypot(...res.transform.translation.map((v, k) => v - held[k])) < 0.01,
    "the first moving output is still at the held transform",
  );
  for (const end = t + 500; t <= end; t += 16) {
    res = lock.update(raw.transform, makeWorldPose([0, 0, 0.5], 0), hmd, 0, t, 1.0);
  }
  assertVec3AlmostEquals(res.transform.translation, raw.transform.translation, 1e-9);
});

Deno.test("root predictor: a skipped update slows the prediction instead of stopping it dead", () => {
  const predictor = new VrcRootPredictor();
  for (let i = 0; i <= 10; i++) {
    predictor.add({ t: i * 40, pose: makeWorldPose([0.04 * i, 0, 0], 0) });
  }
  // 150 ms of silence mid-walk: still moving, slower, and never backwards.
  let prev = predictor.predict(400).pose.position[0];
  for (let t = 411; t <= 550; t += 11) {
    const x = predictor.predict(t).pose.position[0];
    assert(x > prev, `still advancing at ${t}`);
    prev = x;
  }
  assert(predictor.predict(550).velocity[0] > 0.1);
});

/** A constant 1 m/s walk along +X with the given arrival jitter, the stick held throughout. */
function stickWalk(predictor: VrcRootPredictor, jitter: number[], stick: boolean) {
  const samples = jitter.map((j, i) => ({ t: 1000 + i * 40 + j, x: 0.04 * i }));
  let k = 0;
  const shown: number[] = [];
  for (let t = 1000; t < 1000 + (jitter.length - 1) * 40; t += 11) {
    if (stick) predictor.setInput({ t, move: [0, 1], turn: 0, headYawRate: 0 });
    while (k < samples.length && samples[k].t <= t) {
      predictor.add({ t: samples[k].t, pose: makeWorldPose([samples[k].x, 0, 0], 0) });
      k++;
    }
    if (k) shown.push(predictor.display(t).pose.position[0]);
  }
  return shown;
}

Deno.test("sticks: a steady held stick shows a steady speed despite arrival jitter", () => {
  const jitter = [0, 14, -11, 18, -6, 9, -17, 3, 12, -9, 6, -14, 16, -3, 8, -12, 10, -5, 15, -8];
  const spread = (shown: number[]) => {
    const steps = shown.slice(40).map((x, i) => x - shown[39 + i]);
    return Math.max(...steps) - Math.min(...steps);
  };
  const without = spread(stickWalk(new VrcRootPredictor(), jitter, false));
  const withStick = spread(stickWalk(new VrcRootPredictor(), jitter, true));
  assert(withStick < without * 0.6, `stick ${withStick} vs no stick ${without}`);
});

Deno.test("sticks: releasing the stick stops the estimate there, without overshoot", () => {
  const predictor = new VrcRootPredictor();
  for (let i = 0; i <= 10; i++) {
    predictor.setInput({ t: i * 40, move: [0, 1], turn: 0, headYawRate: 0 });
    predictor.add({ t: i * 40, pose: makeWorldPose([0.04 * i, 0, 0], 0) });
  }
  predictor.setInput({ t: 405, move: [0, 0], turn: 0, headYawRate: 0 });
  // VRChat stopped at ~0.40 m; a late sample confirms it.
  predictor.add({ t: 440, pose: makeWorldPose([0.402, 0, 0], 0) });
  for (let t = 410; t <= 700; t += 10) {
    predictor.setInput({ t, move: [0, 0], turn: 0, headYawRate: 0 });
    assert(predictor.predict(t).pose.position[0] < 0.42, `no overshoot at ${t}`);
  }
});

Deno.test("room lock: a held stick breaks the lock at once and keeps it open", () => {
  const solver = new VrcOriginSolver();
  const lock = new VrcOriginRoomLock();
  let t = 0;
  let res = lockStep(solver, lock, makeWorldPose([0, 0, 0], 0), [0, 1.6, 0], 0, 0, t);
  for (; t <= 400; t += 16) {
    res = lockStep(solver, lock, makeWorldPose([0, 0, 0], 0), [0, 1.6, 0], 0, 0, t);
  }
  assertEquals(res.mode, "locked");
  const raw = solver.update(makeWorldPose([0, 0, 0], 0), makeHmdMatrix([0, 1.6, 0], 0));
  for (const end = t + 600; t <= end; t += 16) {
    res = lock.update(raw.transform, makeWorldPose([0, 0, 0], 0), [0, 1.6, 0], 0, t, 0, true);
    assertEquals(res.mode, "moving");
  }
});

Deno.test("stick turning: yaw follows the stick, stops on release, ignores the lagging PhysBone", () => {
  const predictor = new VrcRootPredictor({ turnGainRadPerSec: Math.PI }); // 180°/s at full stick
  let t = 0;
  for (; t <= 300; t += 11) {
    predictor.setInput({ t, move: [0, 0], turn: 0, headYawRate: 0 });
    predictor.add({ t, pose: makeWorldPose([0, 0, 0], 0) });
  }
  // Hold full right for 500 ms: VRChat turns 90°; the PhysBone reading lags ~0.4 s behind.
  const start = t;
  const physbone = (tt: number) =>
    Math.max(0, Math.min(Math.PI / 2, Math.PI * (tt - start - 400) / 1000));
  for (; t <= start + 500; t += 11) {
    predictor.setInput({ t, move: [0, 0], turn: 1, headYawRate: 0 });
    predictor.add({ t, pose: makeWorldPose([0, 0, 0], physbone(t)) });
  }
  assertAlmostEquals(predictor.predict(t).pose.yawRad, Math.PI / 2, 0.06);
  assert(predictor.isStickTurning());
  // Released: the estimate holds at ~90° while the PhysBone catches up, then settles there.
  for (const end = t + 1500; t <= end; t += 11) {
    predictor.setInput({ t, move: [0, 0], turn: 0, headYawRate: 0 });
    predictor.add({ t, pose: makeWorldPose([0, 0, 0], physbone(t)) });
    assertAlmostEquals(predictor.predict(t).pose.yawRad, Math.PI / 2, 0.08, `at ${t - start} ms`);
  }
});

Deno.test("stick turning (v2): yaw follows the measurement, not a dead reckoning with a wrong gain", () => {
  // Gain 180°/s, but VRChat turns at 120°/s: dead reckoning would end 30° ahead after 0.5 s and
  // hold there until a settle. v2 measures yaw without lag, so the estimate tracks it throughout.
  const predictor = new VrcRootPredictor({ turnGainRadPerSec: Math.PI });
  const v2 = (yaw: number): VrcOriginWorldPose => ({ source: "petplay-origin-v2", position: [0, 0, 0], yawRad: yaw });
  const rate = (120 * Math.PI) / 180;
  let t = 0;
  for (; t <= 300; t += 11) {
    predictor.setInput({ t, move: [0, 0], turn: 0, headYawRate: 0 });
    predictor.add({ t, pose: v2(0.001 * Math.sin(t)) });
  }
  const start = t;
  // Measured yaw trails VRChat by ~60 ms.
  const measured = (tt: number) => rate * Math.min(Math.max(0, tt - start - 60), 1000) / 1000;
  const turnEnd = start + 1000;
  for (; t <= turnEnd; t += 11) {
    predictor.setInput({ t, move: [0, 0], turn: 1, headYawRate: 0 });
    predictor.add({ t, pose: v2(measured(t)) });
    assert(predictor.isStickTurning(), `turning at ${t - start} ms`);
  }
  for (const end = t + 1500; t <= end; t += 11) {
    predictor.setInput({ t, move: [0, 0], turn: 0, headYawRate: 0 });
    // Body sway keeps the reading from ever going quiet.
    predictor.add({ t, pose: v2(measured(t) + 0.002 * Math.sin(t / 37)) });
    if (t - turnEnd > 250) {
      assertAlmostEquals(predictor.predict(t).pose.yawRad, measured(t), 0.02, `at ${t - turnEnd} ms after release`);
      assert(!predictor.isStickTurning());
    }
  }
});

Deno.test("hold model: solver: while the stick turns, avatar yaw changes apply 1:1 even toward the old yaw", () => {
  const solver = new VrcOriginSolver({ yawModel: "hold" });
  solver.update(makeWorldPose([0, 0, 0], 0.5), makeHmdMatrix([0, 1.6, 0], 0));
  // Head turned 30° earlier (body didn't follow): playspace yaw stays 0.5.
  const head = (30 * Math.PI) / 180;
  solver.update(makeWorldPose([0, 0, 0], 0.5), makeHmdMatrix([0, 1.6, 0], head));
  // A stick turn of -10° moves rawYaw toward 0.5 (looks like catch-up) but is a turn.
  const r = solver.update(
    makeWorldPose([0, 0, 0], 0.5 - (10 * Math.PI) / 180),
    makeHmdMatrix([0, 1.6, 0], head),
    true,
  );
  assertAlmostEquals(r.transform.yawRad, 0.5 - (10 * Math.PI) / 180, 1e-9);
});

Deno.test("follow model: standing look-around with the root turning late keeps the room lock", () => {
  // VRChat in VR turns the avatar root with the head pose it predicts for display, ~50 ms ahead
  // of the OpenVR pose PetPlay reads (measured 2026-11-27).
  const solver = new VrcOriginSolver();
  const lock = new VrcOriginRoomLock();
  const playspace = -0.9;
  const world = (rootYaw: number) => makeWorldPose([9, 0.2, -4], rootYaw);
  // +-8.6 deg look-around, then a hard head shake (+-40 deg at ~300 deg/s).
  const headAt = (t: number) =>
    t < 4000 ? 0.6 + 0.15 * Math.sin(t / 300) : 0.6 + 0.7 * Math.sin((t - 4000) / 130);
  let res = null;
  let lockedYaw: number | null = null;
  let breaks = 0;
  for (let t = 0; t < 8000; t += 11) {
    const rootYaw = playspace - headAt(t + 50);
    const rate = (headAt(t + 1) - headAt(t - 1)) / 0.002;
    const raw = solver.update(
      world(rootYaw),
      makeHmdMatrix([0.4, 1.6, -0.4], headAt(t)),
      false,
      t,
      rate,
    );
    const prevMode = res?.mode;
    res = lock.update(raw.transform, world(rootYaw), [0.4, 1.6, -0.4], 0.05, t);
    if (prevMode === "locked" && res.mode === "moving") breaks++;
    if (res.mode === "locked") lockedYaw ??= res.transform.yawRad;
  }
  assertEquals(breaks, 0);
  assert(lockedYaw !== null);
  assertAlmostEquals(angleDiffRad(lockedYaw, playspace), 0, (1 * Math.PI) / 180);
});

Deno.test("follow model: a lasting yaw jump is taken after 400 ms, a brief one is ignored, sticks apply 1:1", () => {
  const solver = new VrcOriginSolver();
  const hmd = makeHmdMatrix([0, 1.6, 0], 0);
  let t = 0;
  solver.update(makeWorldPose([0, 0, 0], 0.2), hmd, false, t);
  const jump = (45 * Math.PI) / 180;
  // Brief: 200 ms off, then back.
  for (; t < 200; t += 11) solver.update(makeWorldPose([0, 0, 0], 0.2 + jump), hmd, false, t);
  let r = solver.update(makeWorldPose([0, 0, 0], 0.2), hmd, false, t += 11);
  assertAlmostEquals(angleDiffRad(r.transform.yawRad, 0.2), 0, 1e-6);
  // Lasting (a teleport that turned the player): taken once it has held 400 ms.
  const start = t;
  for (; t < start + 450; t += 11) {
    r = solver.update(makeWorldPose([0, 0, 0], 0.2 + jump), hmd, false, t);
  }
  assertAlmostEquals(angleDiffRad(r.transform.yawRad, 0.2 + jump), 0, 1e-6);
  // Stick turns: 1:1 at once.
  const step = (2 * Math.PI) / 180;
  for (let i = 1; i <= 5; i++) {
    r = solver.update(makeWorldPose([0, 0, 0], 0.2 + jump + i * step), hmd, true, t += 11);
  }
  assertAlmostEquals(angleDiffRad(r.transform.yawRad, 0.2 + jump + 5 * step), 0, 1e-9);
});

Deno.test("follow model: turning head 90 deg while avatar root stays planted does not snap playspace yaw", () => {
  const solver = new VrcOriginSolver();
  const rootYaw = -0.73;
  let t = 0;
  let r = solver.update(makeWorldPose([2.8, 0.19, -6.0], rootYaw), makeHmdMatrix([0, 1.6, 0], -1.7), false, t, 0, true);
  const initialYaw = r.transform.yawRad;
  // Turn HMD +60 deg over 800 ms, then hold still for 2 s while avatar root yaw shifts only 0.6 deg.
  for (t = 16; t <= 2800; t += 16) {
    const u = Math.min(1, t / 800);
    const hmdYaw = -1.7 + (60 * Math.PI / 180) * u;
    const rate = t < 800 ? (60 * Math.PI / 180) / 0.8 : 0;
    const settledRootYaw = t > 100 ? rootYaw - (0.6 * Math.PI / 180) : rootYaw;
    r = solver.update(makeWorldPose([2.8, 0.19, -6.0], settledRootYaw), makeHmdMatrix([0, 1.6, 0], hmdYaw), false, t, rate, true);
    assertAlmostEquals(angleDiffRad(r.transform.yawRad, initialYaw), 0, (1 * Math.PI) / 180, `drifted at ${t}ms`);
  }
});

Deno.test("follow model: a head turn during a stick turn does not stay in the playspace yaw", () => {
  const solver = new VrcOriginSolver();
  const hmdPos: Vec3 = [0.5, 1.2, -0.3];
  // The stick turns the playspace 180°/s for 1 s while the head turns +16° (recorded 2026-11-27).
  const playspaceAt = (t: number) => -0.9 + Math.PI * Math.min(Math.max(0, t - 1000), 1000) / 1000;
  const headTurn = (16 * Math.PI) / 180;
  const headAt = (t: number) => 0.5 + headTurn * Math.min(Math.max(0, t - 1200), 600) / 600;
  let r = null;
  for (let t = 0; t < 3500; t += 11) {
    const rootYaw = playspaceAt(t) - headAt(t);
    const rate = (headAt(t + 1) - headAt(t - 1)) / 0.002;
    const turning = t >= 1000 && t < 2150;
    r = solver.update(makeWorldPose([9, 0.2, -4], rootYaw), makeHmdMatrix(hmdPos, headAt(t)), turning, t, rate);
    if (t >= 2150) {
      assertAlmostEquals(angleDiffRad(r.transform.yawRad, playspaceAt(t)), 0, (0.5 * Math.PI) / 180, `at ${t} ms`);
    }
  }
});

function knownStep(
  solver: VrcOriginSolver,
  lock: VrcOriginRoomLock,
  world: VrcOriginWorldPose,
  hmdPos: Vec3,
  hmdYaw: number,
  hmdSpeed: number,
  now: number,
  stick = false,
) {
  const raw = solver.update(world, makeHmdMatrix(hmdPos, hmdYaw), stick, now);
  return lock.update(raw.transform, world, hmdPos, hmdSpeed, now, 2.0, stick, true);
}

function lockedWithKnownSticks() {
  const solver = new VrcOriginSolver();
  const lock = new VrcOriginRoomLock();
  const world = makeWorldPose([9, 0.2, -4], -1.4);
  let t = 0;
  let res = knownStep(solver, lock, world, [0.4, 1.6, -0.4], 0, 0, t);
  for (; t <= 400; t += 11) res = knownStep(solver, lock, world, [0.4, 1.6, -0.4], 0, 0, t);
  assertEquals(res.mode, "locked");
  return { solver, lock, t, held: res.transform };
}

Deno.test("room lock, known sticks: idle sticks hold the output exactly through head sway", () => {
  const fixture = lockedWithKnownSticks();
  const { solver, lock, held } = fixture;
  let t = fixture.t;
  for (let i = 0; i < 300; i++, t += 11) {
    // The root swings under the neck (20 cm) and looks like 2 m/s "locomotion" while shaking.
    const sway = 0.2 * Math.sin(i / 4);
    const res = knownStep(
      solver,
      lock,
      makeWorldPose([9 + sway, 0.2, -4], -1.4),
      [0.4, 1.6, -0.4],
      0,
      1.2,
      t,
    );
    assertEquals(res.mode, "locked");
    assertEquals(res.transform, held);
  }
});

Deno.test("room lock, known sticks: a lasting desync re-anchors with a slow animation", () => {
  const { solver, lock, held } = lockedWithKnownSticks();
  let t = 500;
  // The world moved 0.6 m under a still head with no stick (a moving platform, a drift).
  const moved = makeWorldPose([9.6, 0.2, -4], -1.4);
  let res = knownStep(solver, lock, moved, [0.4, 1.6, -0.4], 0, 0, t);
  for (; t < 500 + 990; t += 11) {
    res = knownStep(solver, lock, moved, [0.4, 1.6, -0.4], 0, 0, t);
    assertEquals(res.transform, held, `held until the desync has lasted 1 s (at ${t})`);
  }
  for (; t < 500 + 1000 + 700; t += 11) {
    res = knownStep(solver, lock, moved, [0.4, 1.6, -0.4], 0, 0, t);
  }
  assertEquals(res.mode, "locked");
  const mid = translationDelta(res.transform, held);
  assert(mid > 0.05 && mid < 0.55, `mid-animation offset ${mid}`);
  for (; t < 500 + 1000 + 1600; t += 11) {
    res = knownStep(solver, lock, moved, [0.4, 1.6, -0.4], 0, 0, t);
  }
  assertAlmostEquals(translationDelta(res.transform, held), 0.6, 0.02);
});

Deno.test("room lock, known sticks: a teleport re-anchors at once after 300 ms", () => {
  const { solver, lock, held } = lockedWithKnownSticks();
  let t = 500;
  const far = makeWorldPose([40, 3, 12], -1.4);
  let res = knownStep(solver, lock, far, [0.4, 1.6, -0.4], 0, 0, t);
  for (; t < 500 + 320; t += 11) res = knownStep(solver, lock, far, [0.4, 1.6, -0.4], 0, 0, t);
  assert(translationDelta(res.transform, held) > 10);
  assertEquals(res.mode, "locked");
});

Deno.test("room lock, known sticks: a stick unlocks, and release locks again after 300 ms", () => {
  const { solver, lock } = lockedWithKnownSticks();
  let t = 500;
  let res = knownStep(
    solver,
    lock,
    makeWorldPose([9, 0.2, -4], -1.4),
    [0.4, 1.6, -0.4],
    0,
    0,
    t,
    true,
  );
  assertEquals(res.mode, "moving");
  for (let i = 0; i < 40; i++, t += 11) {
    res = knownStep(
      solver,
      lock,
      makeWorldPose([9 + i * 0.02, 0.2, -4], -1.4),
      [0.4, 1.6, -0.4],
      0,
      0,
      t,
      true,
    );
  }
  const releasedAt = t;
  for (; t < releasedAt + 290; t += 11) {
    res = knownStep(
      solver,
      lock,
      makeWorldPose([9.8 + 0.1 * Math.sin(t / 30), 0.2, -4], -1.4),
      [0.4, 1.6, -0.4],
      0,
      1.5,
      t,
    );
    assertEquals(res.mode, "moving");
  }
  for (; t < releasedAt + 320; t += 11) {
    res = knownStep(
      solver,
      lock,
      makeWorldPose([9.8 + 0.1 * Math.sin(t / 30), 0.2, -4], -1.4),
      [0.4, 1.6, -0.4],
      0,
      1.5,
      t,
    );
  }
  assertEquals(res.mode, "locked");
});

function translationDelta(a: { translation: Vec3 }, b: { translation: Vec3 }): number {
  return Math.hypot(...a.translation.map((v, k) => v - b.translation[k]));
}

Deno.test("root predictor (v2): releasing the move stick mid-jump keeps horizontal momentum", () => {
  const predictor = new VrcRootPredictor();
  const v2 = (pos: Vec3, yaw = 0): VrcOriginWorldPose => ({
    source: "petplay-origin-v2",
    position: pos,
    yawRad: yaw,
  });
  let t = 0;
  // Walk forward (+Z) at 3.5 m/s for 300 ms.
  for (; t <= 300; t += 20) {
    predictor.setInput({ t, move: [0, 1], turn: 0, headYawRate: 0, jump: false });
    predictor.add({ t, pose: v2([0, 0, 3.5 * t / 1000]) });
  }
  // Jump and release the stick mid-air: VRChat keeps flying horizontally at 3.5 m/s.
  const tJump = t;
  const zJump = 3.5 * tJump / 1000;
  for (; t <= tJump + 400; t += 20) {
    const dt = (t - tJump) / 1000;
    const y = Math.max(0, 2.9 * dt - 0.5 * 9.6 * dt * dt);
    const z = zJump + 3.5 * dt;
    predictor.setInput({ t, move: [0, 0], turn: 0, headYawRate: 0, jump: t === tJump });
    predictor.add({ t, pose: v2([0, y, z]) });
    const disp = predictor.display(t);
    assert(
      Math.abs(disp.pose.position[2] - z) < 0.12,
      `horizontal lag at +${t - tJump}ms: ${Math.abs(disp.pose.position[2] - z).toFixed(3)} m`,
    );
  }
});

Deno.test("root predictor (v2): stick velocity feedforward anticipates walk start and falls back on walls", () => {
  const predictor = new VrcRootPredictor();
  const v2 = (pos: Vec3, yaw = 0): VrcOriginWorldPose => ({
    source: "petplay-origin-v2",
    position: pos,
    yawRad: yaw,
  });
  predictor.add({ t: 0, pose: v2([0, 0, 0], 0) });
  predictor.setInput({ t: 10, move: [0, 1], turn: 0, headYawRate: 0 });
  // Immediate velocity response before any moving OSC sample arrives.
  assert(predictor.predict(20).velocity[2] > 1.0, "feedforward starts velocity at once");
  // Now press against a wall: position stays at 0 -> predictor must not drift through the wall.
  for (let t = 20; t <= 400; t += 20) {
    predictor.setInput({ t, move: [0, 1], turn: 0, headYawRate: 0 });
    predictor.add({ t, pose: v2([0, 0, 0.0001 * (t % 40)], 0) });
  }
  assert(Math.abs(predictor.display(400).pose.position[2]) < 0.05, "wall stops drift");
});

Deno.test("room lock: a clean stick break from rest does not drag behind with a blend", () => {
  const { solver, lock } = lockedWithKnownSticks();
  let t = 500;
  // Break the lock with the stick while still at the locked pose (zero offset), then walk.
  let res = knownStep(solver, lock, makeWorldPose([9, 0.2, -4], -1.4), [0.4, 1.6, -0.4], 0, 0, t, true);
  assertEquals(res.mode, "moving");
  t += 100;
  const walked = makeWorldPose([9.35, 0.2, -4], -1.4);
  const raw = solver.update(walked, makeHmdMatrix([0.4, 1.6, -0.4], 0), false, t);
  res = lock.update(raw.transform, walked, [0.4, 1.6, -0.4], 0, t, 3.5, true, true);
  assertVec3AlmostEquals(res.transform.translation, raw.transform.translation, 1e-6);
});
