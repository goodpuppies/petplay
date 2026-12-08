import { assert, assertEquals } from "@std/assert";
import React from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { advance } from "@react-three/fiber/webgpu";
import { createRayPointer } from "@pmndrs/pointer-events";
import { createR3FExtractionRoot } from "../submodules/raythree/src/lib.ts";
import { WebXRRaythreeSceneBridge } from "./webxrRaythreeScene.ts";
import type { WebXRShadowFrame } from "./webxrhost.ts";
import { UiActorHost } from "./uiActorHost.ts";
import { OverlaySceneMultiplexer } from "./overlaySceneMerge.ts";
import { resolveRenderAnchors } from "./overlayRenderTracking.ts";
import { OverlayRayArbiter } from "./overlayRayArbiter.ts";
import type { OverlayScenePacket } from "./overlaySceneWire.ts";
import { controllerGripOffset } from "./environment/controllerGripOffset.ts";
import { controllerWristTransform, WristMenuPanel } from "./environment/wristMenu/logic.tsx";
import { getActiveFacingFadeCount } from "./environment/facingVisibility.tsx";
import { getWindowLayerVisible, setWindowLayerVisible } from "./environment/windowLayerMode.ts";
import { applyRemoteSettingsSnapshot, getSettings } from "./settings.ts";

function makeShadowFrame(): WebXRShadowFrame {
  return {
    frameCount: 1,
    eyeWidth: 1024,
    eyeHeight: 1024,
    outputWidth: 2048,
    outputHeight: 1024,
    leftEyeViewMatrix: new Float32Array(16),
    leftEyeProjectionMatrix: new Float32Array(16),
    rightEyeViewMatrix: new Float32Array(16),
    rightEyeProjectionMatrix: new Float32Array(16),
    viewerPosition: new Float32Array(3),
    viewerQuaternion: new Float32Array(4),
    leftEyePosition: new Float32Array(3),
    leftEyeQuaternion: new Float32Array(4),
    rightEyePosition: new Float32Array(3),
    rightEyeQuaternion: new Float32Array(4),
    lookRotation: new Float32Array(16),
    halfFovInRadians: 0.9,
    ipdMeters: 0.064,
  };
}

function makeAimRayMatrix(origin: THREE.Vector3, target: THREE.Vector3): THREE.Matrix4 {
  const m = new THREE.Matrix4().lookAt(origin, target, new THREE.Vector3(0, 1, 0));
  m.setPosition(origin);
  return m;
}

Deno.test({
  name: "decoupled chromeUi wrist pipeline: arbiter hit aligns with grip-anchored WristMenuPanel and clicks toggle Windows",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const prevSettings = getSettings();
  const prevVisible = getWindowLayerVisible();
  setWindowLayerVisible(false);
  applyRemoteSettingsSnapshot({
    ...prevSettings,
    wristMenuHand: "right",
    wristMenuScale: 1,
    wristMenuHideAngle: 0, // disable tilt fade for deterministic hit-test geometry check
  });

  const r3f = await createR3FExtractionRoot({
    width: 1024,
    height: 1024,
    camera: { position: [0, 1.6, 0], fov: 90, near: 0.05, far: 100 },
  });
  const bridge = new WebXRRaythreeSceneBridge();
  let anchorGroup: THREE.Group | null = null;
  let host: UiActorHost | null = null;

  try {
    const transform = controllerWristTransform("right", 1);
    r3f.render(
      React.createElement(
        "group",
        {
          ref: (g: THREE.Group | null) => {
            anchorGroup = g;
          },
          matrixAutoUpdate: false,
          userData: { renderTrackingAnchor: "right-hand" },
        },
        React.createElement(WristMenuPanel, {
          hostHandedness: "right",
          transform,
          attachedToController: true,
          actorId: null,
        }),
      ),
    );
    advance(performance.now());
    await new Promise((r) => setTimeout(r, 20));
    advance(performance.now());
    assert(anchorGroup != null, "wrist anchor group should mount");

    // Pose the right controller target-ray in front of the viewer and derive the exact
    // `${hand}-hand` grip anchor (`targetRay * controllerGripOffset("right")`) used by
    // both `overlayRenderOwner` and `webxr.forwardWristPosesToChromeUi`.
    const rightRayMat = new THREE.Matrix4().compose(
      new THREE.Vector3(0.18, 1.35, -0.45),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.25, -0.35, 0.15)),
      new THREE.Vector3(1, 1, 1),
    );
    const rightGripMat = rightRayMat.clone().multiply(controllerGripOffset("right"));

    const setAnchorMatrix = (mat: THREE.Matrix4) => {
      const g = anchorGroup!;
      g.matrix.copy(mat);
      g.matrixWorld.copy(mat);
      g.matrix.decompose(g.position, g.quaternion, g.scale);
      g.matrixWorldNeedsUpdate = true;
      g.updateMatrixWorld(true);
    };

    setAnchorMatrix(rightGripMat);

    const shadow = makeShadowFrame();
    const sent: OverlayScenePacket[] = [];
    const mux = new OverlaySceneMultiplexer();
    const arbiter = new OverlayRayArbiter();
    let seq = 0;

    host = new UiActorHost({
      sourceId: "chrome",
      ackTarget: "chrome_ui_test",
      getActiveSpringCount: () => getActiveFacingFadeCount(),
      stepAndExtract: (nowMs) => {
        advance(nowMs);
        const scene = r3f.getScene();
        const camera = r3f.getCamera();
        if (!scene || !camera) return null;
        shadow.frameCount = ++seq;
        return bridge.buildPayload({ scene, leftCamera: camera, rightCamera: camera }, shadow);
      },
      sendPacket: (p) => sent.push(p),
    });

    assert(host.tickOnce(performance.now()), "chromeUi host should emit an initial packet");
    const rx = mux.receivePacket(sent[0]!);
    assert(rx.result.accepted, "multiplexer should accept chrome packet");
    host.handleAck(rx.result.delivery);

    const merged = mux.current();
    assert(merged != null, "multiplexer should produce merged payload");
    assert(
      (merged.payload.ui.surfaces?.length ?? 0) > 0,
      "chromeUi should emit at least one ui.surface for OverlayRayArbiter",
    );

    // Re-pose the decoded payload with `overlayRenderOwner`'s live `right-hand` grip anchor,
    // and locate the "Windows" (layout) tile directly on the rendered surface quad.
    const resolvedCount = resolveRenderAnchors(merged.payload, {
      "right-hand": rightGripMat.elements,
    });
    assert(resolvedCount > 0, "resolveRenderAnchors should re-pose wrist items");
    const anchored = merged.payload;
    const surface = anchored.ui.surfaces![0]!;
    const surfaceMat = new THREE.Matrix4().fromArray(surface.worldMatrix);
    const buttonWorldPos = new THREE.Vector3(-201 / 528, -66 / 528, 0).applyMatrix4(surfaceMat);
    const panelNormal = new THREE.Vector3(
      surface.worldMatrix[8]!,
      surface.worldMatrix[9]!,
      surface.worldMatrix[10]!,
    ).normalize();
    const rayOrigin = buttonWorldPos.clone().addScaledVector(panelNormal, 0.45);
    const aimRayMat = makeAimRayMatrix(rayOrigin, buttonWorldPos);

    // 1. OverlayRayArbiter must focus "chrome" when the left hand aims at the rendered button.
    const changes = arbiter.update(
      anchored,
      { "right-hand": rightGripMat.elements, "left-ray": aimRayMat.elements },
      mux.sourceIdSet(),
    );
    assertEquals(changes.length, 1);
    assertEquals(changes[0]!.hand, "left");
    assertEquals(changes[0]!.nextSourceId, "chrome");

    // 2. Host hand ("right") pointer must be blocked by `isPointerBlockedByHost`.
    const getCamera = () => r3f.getCamera() as unknown as THREE.PerspectiveCamera;
    const makePointer = (hand: "left" | "right") => {
      const space = new THREE.Object3D();
      space.matrixAutoUpdate = false;
      const inputSource = {
        handedness: hand,
        gamepad: { buttons: [{ value: 0 }], axes: [0, 0, 0, 0] },
      } as unknown as XRInputSource;
      const pointer = createRayPointer(
        getCamera,
        { current: space },
        { hand, inputSource },
        {},
        "ray",
      );
      return { space, pointer };
    };

    const scene = r3f.getScene()!;
    const rightPtr = makePointer("right");
    rightPtr.space.matrix.copy(aimRayMat);
    rightPtr.space.matrixWorld.copy(aimRayMat);
    rightPtr.space.matrix.decompose(
      rightPtr.space.position,
      rightPtr.space.quaternion,
      rightPtr.space.scale,
    );
    scene.updateMatrixWorld();
    const t0 = performance.now();
    rightPtr.pointer.move(scene, { timeStamp: t0 });
    rightPtr.pointer.down({ button: 0, timeStamp: t0 + 1 });
    rightPtr.pointer.up({ button: 0, timeStamp: t0 + 2 });
    advance(t0 + 16);
    assertEquals(
      getWindowLayerVisible(),
      false,
      "host hand ray must not click its own wrist menu",
    );

    // 3. Regression check: without controllerGripOffset on the wrist anchor, the ray aimed at the
    //    rendered grip-anchored button misses the panel.
    setAnchorMatrix(rightRayMat);
    const leftPtr = makePointer("left");
    leftPtr.space.matrix.copy(aimRayMat);
    leftPtr.space.matrixWorld.copy(aimRayMat);
    leftPtr.space.matrix.decompose(
      leftPtr.space.position,
      leftPtr.space.quaternion,
      leftPtr.space.scale,
    );
    scene.updateMatrixWorld();
    leftPtr.pointer.move(scene, { timeStamp: t0 + 20 });
    leftPtr.pointer.down({ button: 0, timeStamp: t0 + 21 });
    leftPtr.pointer.up({ button: 0, timeStamp: t0 + 22 });
    advance(t0 + 36);
    assertEquals(
      getWindowLayerVisible(),
      false,
      "un-offset target-ray anchor should miss the grip-anchored rendered button",
    );

    // 4. With the proper grip-offset anchor matrix, the opposite hand's click hits "Windows"
    //    and toggles `windowLayerVisible` to true!
    setAnchorMatrix(rightGripMat);
    scene.updateMatrixWorld();
    leftPtr.pointer.move(scene, { timeStamp: t0 + 40 });
    leftPtr.pointer.down({ button: 0, timeStamp: t0 + 41 });
    leftPtr.pointer.up({ button: 0, timeStamp: t0 + 42 });
    await new Promise((r) => setTimeout(r, 20));
    advance(t0 + 56);
    assertEquals(
      getWindowLayerVisible(),
      true,
      "opposite hand ray aimed at the rendered 'Windows' button must toggle windowLayerVisible",
    );
  } finally {
    host?.stop();
    r3f.dispose();
    setWindowLayerVisible(prevVisible);
    applyRemoteSettingsSnapshot(prevSettings);
  }
});
