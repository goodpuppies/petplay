import { assert, assertEquals, assertLess } from "@std/assert";
import * as THREE from "three";
import { CarrySmoother } from "./environment/grabSmoothing.ts";
import {
  notifyFollowStart,
  registerDisplaySync,
  requestFollowRelease,
  setFollowReleaseSender,
  setFollowStartSender,
  settleFollowRelease,
} from "./environment/controllerDeviceFrames.ts";
import { resolveRenderAnchors, type RenderAnchors } from "./overlayRenderTracking.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

function translationMatrix(x: number, y: number, z: number): Float64Array {
  const m = new THREE.Matrix4().makeTranslation(x, y, z);
  return Float64Array.from(m.elements);
}

function posOf(m: ArrayLike<number>): THREE.Vector3 {
  return new THREE.Vector3(Number(m[12]), Number(m[13]), Number(m[14]));
}

Deno.test("CarrySmoother.seed prevents grab-start teleport when hand moved during IPC delay", () => {
  const smoother = new CarrySmoother();
  const grabStartHand = translationMatrix(0, 1.0, 0);
  // Hand moved 25 mm during the ~28 ms IPC delay before the presenter's first carried frame.
  const liveHandNow = translationMatrix(0.025, 1.0, 0);

  smoother.seed(grabStartHand, 1000 - 13.33);
  const frame0 = smoother.step(liveHandNow, 0.8, 1000);
  const step0Mm = posOf(frame0.elements).distanceTo(posOf(grabStartHand)) * 1000;

  // Without seed(), frame 0 would teleport 25 mm immediately; with seed() at sm=0.8 it glides < 5 mm.
  assert(step0Mm > 0.1, `expected smooth motion toward hand, got ${step0Mm} mm`);
  assertLess(step0Mm, 5, `expected smooth glide < 5 mm on frame 0, got ${step0Mm} mm`);
});

Deno.test("resolveRenderAnchors + seeded CarrySmoother eliminates frame-0 grab-start discontinuity", () => {
  // Window resting at (0, 1.2, -1.0); webxr grabbed when hand was at (0, 1.0, 0).
  const windowResting = translationMatrix(0, 1.2, -1.0);
  const localMatrix = translationMatrix(0, 0.2, -1.0);
  const payload = {
    frame: { frameCount: 1, leftEyeProjectionMatrix: new Float32Array(16), rightEyeProjectionMatrix: new Float32Array(16) },
    leftEye: { assets: { geometries: [], materials: [], textures: [] }, frame: { camera: {}, lights: [], instances: [] }, warnings: [] },
    rightEye: { assets: { geometries: [], materials: [], textures: [] }, frame: { camera: {}, lights: [], instances: [] }, warnings: [] },
    ui: {
      panels: [],
      texts: [],
      images: [],
      surfaces: [{
        surfaceId: "ui-test-1",
        rootIndex: 0,
        worldMatrix: new Float64Array(windowResting),
        pixelWidth: 512,
        pixelHeight: 512,
        contentRevision: 1,
        renderAnchor: {
          space: "right-ray" as const,
          follow: true as const,
          smoothing: 0.8,
          localMatrix,
        },
      }],
    },
  } as unknown as WebXRRaythreeRenderPayload;

  // 28 ms later, hand is 25 mm further right when overlay_renderer resolves frame 0.
  const anchors: RenderAnchors = { "right-ray": translationMatrix(0.025, 1.0, 0) };
  const smoother = new CarrySmoother();
  const seedLocal = new THREE.Matrix4();
  const seedFrame = new THREE.Matrix4();
  const nowMs = 5000;

  resolveRenderAnchors(
    payload,
    anchors,
    undefined,
    undefined,
    undefined,
    (_key, frame, amount, anchor, itemWorldMatrix) => {
      seedLocal.fromArray(anchor.localMatrix);
      seedFrame.fromArray(itemWorldMatrix).multiply(seedLocal.invert());
      smoother.seed(seedFrame.elements, nowMs - 13.33);
      return smoother.step(frame, amount, nowMs).elements;
    },
  );

  const afterPos = posOf(payload.ui.surfaces![0]!.worldMatrix);
  const jumpMm = afterPos.distanceTo(posOf(windowResting)) * 1000;
  assertLess(jumpMm, 5, `expected frame-0 jump < 5 mm (was 25 mm unseeded), got ${jumpMm} mm`);
});

Deno.test("mid-push/pull release landing pointer divides out targetLocal for 0 mm snap", () => {
  // Simulate displayOverlayHost carrying a display while joystick push/pull advances targetLocal
  // 66 mm ahead of the smoothed entry.local.
  const handFrame = new THREE.Matrix4().makeTranslation(0.2, 1.1, -0.3);
  const smoothedLocal = new THREE.Matrix4().makeTranslation(0, 0, -1.0);
  const targetLocal = new THREE.Matrix4().makeTranslation(0, 0, -1.066); // +66 mm along -Z ray

  // Display is visually frozen at pinned = handFrame * smoothedLocal.
  const pinned = handFrame.clone().multiply(smoothedLocal);

  // OverlayPoseDriver.freezeCarried computes landing pointer = pinned * inv(targetLocal).
  const landingPointer = pinned.clone().multiply(targetLocal.clone().invert());

  // webxr's landOnLatch computes landed = landingPointer * follow.latched (= targetLocal).
  const landed = landingPointer.clone().multiply(targetLocal);

  const snapMm = posOf(landed.elements).distanceTo(posOf(pinned.elements)) * 1000;
  assertLess(snapMm, 0.01, `expected 0 mm release snap mid-push/pull, got ${snapMm} mm`);
});

Deno.test("controllerDeviceFrames: settleFollowRelease returns carry once and notifyFollowStart fires", () => {
  const events: string[] = [];
  setFollowStartSender(({ space, pairSpace }) => {
    events.push(`start:${space}${pairSpace ? `+${pairSpace}` : ""}`);
  });
  let capturedSeq = -1;
  setFollowReleaseSender((carry, seq) => {
    capturedSeq = seq;
    events.push(`rel:${carry.space}:${seq}`);
    return true;
  });
  const unregSync = registerDisplaySync(() => events.push("sync"));

  try {
    notifyFollowStart({ space: "right-ray" });
    let landedPose: ArrayLike<number> | null = null;
    requestFollowRelease({ space: "right-ray", smoothing: 0.8 }, (pose) => {
      landedPose = pose;
    });
    assert(capturedSeq > 0);
    const pose = Array.from(translationMatrix(1, 2, 3));
    const first = settleFollowRelease(capturedSeq, pose);
    const second = settleFollowRelease(capturedSeq, pose);

    assertEquals(first?.space, "right-ray");
    assertEquals(second, null);
    assertEquals(landedPose, pose);
    assertEquals(events[0], "start:right-ray");
    assert(events[1]!.startsWith("rel:right-ray:"));
  } finally {
    unregSync();
    setFollowStartSender(null);
    setFollowReleaseSender(null);
  }
});
