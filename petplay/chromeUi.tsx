/**
 * Dedicated Chrome UI actor (`sourceId: "chrome"`) hosting `WristMenuPanel` + `WristToastStack`.
 *
 * Booted eagerly alongside `overlayRenderOwner` during VR session startup so the wrist menu
 * and toast stack live off `webxr`'s main JS thread/heap. `overlayRenderOwner` re-poses
 * `renderTrackingAnchor: "${hand}-hand"` at 120 Hz from fresh OpenVR poses while `chromeUi`
 * sleeps at 0 Hz whenever no hand is focused, no springs are running, and `FacingVisibility`
 * has settled.
 */
import React, { useLayoutEffect, useMemo } from "react";
import * as THREE from "three";
import { advance } from "@react-three/fiber/webgpu";
import { actorState, PostMan } from "../submodules/stageforge/mod.ts";
import {
  createR3FExtractionRoot,
  type R3FExtractionRoot,
} from "../submodules/raythree/src/lib.ts";
import { createRayPointer, type Pointer } from "@pmndrs/pointer-events";
import { WebXRRaythreeSceneBridge } from "../classes/webxrRaythreeScene.ts";
import type { WebXRShadowFrame } from "../classes/webxrhost.ts";
import type { SceneDelivery } from "../classes/overlaySceneDelivery.ts";
import {
  FocusButtonGate,
  type RayFocusMessage,
  UiActorHost,
} from "../classes/uiActorHost.ts";
import type { ArbiterHand } from "../classes/overlayRayArbiter.ts";
import { RAY_CLICK_MS, rayInputTime } from "../classes/environment/rayClick.ts";
import { getActiveSpringCount } from "../classes/environment/ui/motion.ts";
import {
  getActiveFacingFadeCount,
  lastFacingSample,
} from "../classes/environment/facingVisibility.tsx";
import {
  applyRemoteSetting,
  applyRemoteSettingsSnapshot,
  getSettings,
  setSettingChangeHook,
  type SettingKey,
  type Settings,
  useSetting,
} from "../classes/settings.ts";
import {
  type HapticHand,
  type HapticPulse,
  registerPointerHand,
  setHapticSink,
} from "../classes/environment/haptics.ts";
import {
  registerGrabPointerHand,
  setJoystickYReader,
} from "../classes/environment/oneHandScale.ts";
import {
  getWorkspaceLayoutSnapshot,
  publishWorkspaceLayout,
  registerWorkspaceLayoutActions,
  type WorkspaceLayoutSnapshot,
} from "../classes/environment/workspaceLayoutStore.ts";
import {
  applyExternalSettingsOpen,
  isSettingsWindowOpen,
  setExternalSettingsHandler,
} from "../classes/environment/settingsWindowStore.ts";
import {
  getWindowLayerVisible,
  subscribeLayoutRecenter,
  subscribeWindowLayerVisible,
} from "../classes/environment/windowLayerMode.ts";
import {
  getToolEditMode,
  subscribeToolEditMode,
} from "../classes/environment/toolEditMode.ts";
import { wristButtons } from "../classes/mods/contributions.ts";
import type { ModWristButtonSnapshot } from "../classes/mods/mod.ts";
import { pushToast, type ToastInput, toastQueue } from "../classes/environment/toastStore.ts";
import { type BatteryReadings, batteryStore } from "../classes/environment/batteryStore.ts";
import {
  controllerWristTransform,
  WristMenuPanel,
} from "../classes/environment/wristMenu/logic.tsx";
import { getControllerModel, setLaserControllerModel } from "../classes/environment/laserOffset.ts";
import {
  setFollowReleaseSender,
  setFollowStartSender,
  settleFollowRelease,
} from "../classes/environment/controllerDeviceFrames.ts";

const SOURCE_ID = "chrome";

export type StartChromeUiPayload = {
  webxrTarget: string;
  renderOwnerTarget: string;
  wristMenuActorId?: string | null;
  settings?: Partial<Settings>;
  workspaceLayout?: WorkspaceLayoutSnapshot;
  settingsOpen?: boolean;
  desktopDriven?: boolean;
  controllerModels?: { left?: string | null; right?: string | null };
};

export type WristPosesPayload = {
  headMatrix: number[];
  leftHandMatrix?: number[] | null;
  rightHandMatrix?: number[] | null;
  desktopDriven?: boolean;
};

export type ChromeRayInputPayload = {
  hand: ArbiterHand;
  rayMatrix: number[];
  triggerDown: boolean;
  triggerValue?: number;
  squeezeDown: boolean;
  joystickY?: number;
  /** `rayInputSentAt` */
  sentAt?: number;
};

type HandPointer = {
  space: THREE.Object3D;
  rayPointer: Pointer;
  grabPointer: Pointer;
  unregisterHand: () => void;
  unregisterGrab: () => void;
  triggerButton: { value: number };
  joystickY: number;
  triggerDown: boolean;
  squeezeDown: boolean;
  focused: boolean;
  buttons: FocusButtonGate;
};

const state = actorState({
  name: "chrome_ui",
  started: false,
  desktopDriven: false,
  webxrTarget: null as string | null,
  renderOwnerTarget: null as string | null,
  wristMenuActorId: null as string | null,
});

let r3f: R3FExtractionRoot | null = null;
let bridge: WebXRRaythreeSceneBridge | null = null;
let uiHost: UiActorHost | null = null;
let frameSeq = 0;
let hands: Record<ArbiterHand, HandPointer> | null = null;
let unregisterWorkspaceActions: (() => void) | null = null;
let unsubWindowLayer: (() => void) | null = null;
let unsubToolEdit: (() => void) | null = null;
let unsubRecenter: (() => void) | null = null;
let unsubToasts: (() => void) | null = null;
let toastExpiryTimer: ReturnType<typeof setInterval> | null = null;
let minuteClockTimer: ReturnType<typeof setTimeout> | null = null;

function syncToastExpiryTimer(): void {
  const hasToasts = toastQueue.visible().length > 0 || toastQueue.pending() > 0;
  if (hasToasts && toastExpiryTimer == null) {
    toastExpiryTimer = setInterval(() => {
      toastQueue.tick();
      if (toastQueue.visible().length === 0 && toastQueue.pending() === 0) {
        if (toastExpiryTimer != null) {
          clearInterval(toastExpiryTimer);
          toastExpiryTimer = null;
        }
      }
    }, 500);
  } else if (!hasToasts && toastExpiryTimer != null) {
    clearInterval(toastExpiryTimer);
    toastExpiryTimer = null;
  }
}

function scheduleMinuteClockWake(): void {
  if (minuteClockTimer != null) {
    clearTimeout(minuteClockTimer);
    minuteClockTimer = null;
  }
  const now = Date.now();
  const msUntilNextMinute = 60_000 - (now % 60_000) + 150;
  minuteClockTimer = setTimeout(() => {
    minuteClockTimer = null;
    if (!state.started) return;
    uiHost?.wake(2);
    scheduleMinuteClockWake();
  }, msUntilNextMinute);
}

const wristAnchorRef: { current: THREE.Group | null } = { current: null };
let latestHeadMatrix: number[] | null = null;
let latestLeftHandMatrix: number[] | null = null;
let latestRightHandMatrix: number[] | null = null;
let currentWristHand: "left" | "right" = "left";

const dummyShadowFrame: WebXRShadowFrame = {
  frameCount: 0,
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

function applyActiveWristAnchor(): void {
  const activeMat = currentWristHand === "right" ? latestRightHandMatrix : latestLeftHandMatrix;
  const anchor = wristAnchorRef.current;
  if (anchor && activeMat && activeMat.length >= 16) {
    anchor.matrix.fromArray(activeMat);
    anchor.matrixWorld.copy(anchor.matrix);
    anchor.matrix.decompose(anchor.position, anchor.quaternion, anchor.scale);
    anchor.matrixWorldNeedsUpdate = true;
    anchor.updateMatrixWorld(true);
  }
}

function ChromeWristRoot({ actorId }: { actorId: string | null }) {
  const hand = useSetting("wristMenuHand");
  const scale = useSetting("wristMenuScale");
  currentWristHand = hand;
  const transform = useMemo(() => controllerWristTransform(hand, scale), [hand, scale]);
  useLayoutEffect(() => {
    applyActiveWristAnchor();
  }, [hand]);
  return (
    <group
      ref={(g) => {
        wristAnchorRef.current = g;
        if (g) applyActiveWristAnchor();
      }}
      matrixAutoUpdate={false}
      userData={{ renderTrackingAnchor: `${hand}-hand` }}
    >
      <WristMenuPanel
        hostHandedness={hand}
        transform={transform}
        attachedToController
        actorId={actorId}
      />
    </group>
  );
}

function setGrabLock(hand: ArbiterHand, locked: boolean): void {
  if (!state.renderOwnerTarget) return;
  PostMan.PostMessage({
    target: state.renderOwnerTarget,
    type: "SETRAYGRABLOCK",
    payload: { hand, sourceId: locked ? SOURCE_ID : null, from: SOURCE_ID },
  });
}

function createHandPointer(hand: ArbiterHand, getCamera: () => THREE.Camera): HandPointer {
  const space = new THREE.Object3D();
  space.matrixAutoUpdate = false;
  const triggerButton = { value: 0 };
  const syntheticInputSource = {
    handedness: hand,
    gamepad: { buttons: [triggerButton], axes: [0, 0, 0, 0] },
  } as unknown as XRInputSource;
  const pointerState = { hand, inputSource: syntheticInputSource };
  const rayPointer = createRayPointer(
    getCamera as unknown as () => THREE.PerspectiveCamera,
    { current: space },
    pointerState,
    { clickThresholdMs: RAY_CLICK_MS },
    "ray",
  );
  const grabPointer = createRayPointer(
    getCamera as unknown as () => THREE.PerspectiveCamera,
    { current: space },
    pointerState,
    { clickThresholdMs: RAY_CLICK_MS },
    "grab",
  );
  const unregisterHand = registerPointerHand(rayPointer.id, hand);
  const unregisterGrab = registerGrabPointerHand(grabPointer, hand, syntheticInputSource, "ray");
  return {
    space,
    rayPointer,
    grabPointer,
    unregisterHand,
    unregisterGrab,
    triggerButton,
    joystickY: 0,
    triggerDown: false,
    squeezeDown: false,
    focused: false,
    buttons: new FocusButtonGate(),
  };
}

function applyRayInput(input: ChromeRayInputPayload): void {
  if (!hands || !r3f) return;
  const scene = r3f.getScene();
  if (!scene) return;
  const hp = hands[input.hand];
  if (!hp.focused && !hp.squeezeDown) return;

  hp.space.matrix.fromArray(input.rayMatrix);
  hp.space.matrixWorld.copy(hp.space.matrix);
  hp.space.matrix.decompose(hp.space.position, hp.space.quaternion, hp.space.scale);
  const { trigger: triggerDown, squeeze: squeezeDown } = hp.buttons.filter(
    input.triggerDown,
    input.squeezeDown,
  );
  hp.triggerButton.value = triggerDown ? input.triggerValue ?? 1 : 0;
  hp.joystickY = input.joystickY ?? 0;

  const timeStamp = rayInputTime(input.sentAt);
  const nativeEvent = { timeStamp };

  scene.updateMatrixWorld();
  hp.rayPointer.move(scene, nativeEvent);
  hp.grabPointer.move(scene, nativeEvent);

  if (triggerDown && !hp.triggerDown) {
    hp.rayPointer.down({ button: 0, timeStamp });
  } else if (!triggerDown && hp.triggerDown) {
    hp.rayPointer.up({ button: 0, timeStamp });
  }
  if (squeezeDown && !hp.squeezeDown) {
    setGrabLock(input.hand, true);
    hp.grabPointer.down({ button: 0, timeStamp });
  } else if (!squeezeDown && hp.squeezeDown) {
    hp.grabPointer.up({ button: 0, timeStamp });
    setGrabLock(input.hand, false);
  }
  hp.triggerDown = triggerDown;
  hp.squeezeDown = squeezeDown;
  uiHost?.wake(2);
}

function clearHandPointer(hand: ArbiterHand): void {
  if (!hands || !r3f) return;
  const scene = r3f.getScene();
  const hp = hands[hand];
  hp.focused = false;
  hp.triggerButton.value = 0;
  hp.joystickY = 0;
  const timeStamp = performance.now();
  if (hp.triggerDown) {
    hp.rayPointer.up({ button: 0, timeStamp });
    hp.triggerDown = false;
  }
  if (hp.squeezeDown) {
    hp.grabPointer.up({ button: 0, timeStamp });
    hp.squeezeDown = false;
    setGrabLock(hand, false);
  }
  if (scene) {
    hp.rayPointer.exit({ timeStamp });
    hp.grabPointer.exit({ timeStamp });
  }
}

function applyDesktopDriven(next: boolean): void {
  if (state.desktopDriven === next) return;
  state.desktopDriven = next;
  if (next) {
    if (hands) {
      clearHandPointer("left");
      clearHandPointer("right");
    }
    if (state.renderOwnerTarget) {
      PostMan.PostMessage({
        target: state.renderOwnerTarget,
        type: "REMOVEOVERLAYSOURCE",
        payload: { sourceId: SOURCE_ID },
      });
    }
    uiHost?.resetTransport(false);
  } else {
    uiHost?.resetTransport(true);
  }
}

function applyWristPoses(poses: WristPosesPayload): void {
  if (poses.desktopDriven !== undefined) {
    applyDesktopDriven(poses.desktopDriven);
  }
  if (state.desktopDriven) return;
  if (!r3f) return;
  const camera = r3f.getCamera();
  if (camera && poses.headMatrix.length >= 16) {
    latestHeadMatrix = poses.headMatrix;
    camera.matrixAutoUpdate = false;
    camera.matrix.fromArray(poses.headMatrix);
    camera.matrixWorld.copy(camera.matrix);
    camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
  }
  if (poses.leftHandMatrix !== undefined) latestLeftHandMatrix = poses.leftHandMatrix;
  if (poses.rightHandMatrix !== undefined) latestRightHandMatrix = poses.rightHandMatrix;

  applyActiveWristAnchor();
  // Wake 1 frame so FacingVisibility updates gaze-angle fade and publishes if visibility changed.
  uiHost?.wake(1);
}

async function start(payload: StartChromeUiPayload) {
  state.webxrTarget = payload.webxrTarget;
  state.renderOwnerTarget = payload.renderOwnerTarget;
  state.wristMenuActorId = payload.wristMenuActorId ?? null;
  state.desktopDriven = payload.desktopDriven ?? false;

  if (payload.settings) {
    applyRemoteSettingsSnapshot(payload.settings);
  }
  if (payload.controllerModels) {
    if (payload.controllerModels.left !== undefined) {
      setLaserControllerModel("left", payload.controllerModels.left);
    }
    if (payload.controllerModels.right !== undefined) {
      setLaserControllerModel("right", payload.controllerModels.right);
    }
  }
  if (payload.workspaceLayout) {
    publishWorkspaceLayout(payload.workspaceLayout);
  }
  if (payload.settingsOpen !== undefined) {
    applyExternalSettingsOpen(payload.settingsOpen);
  }

  setSettingChangeHook((key: SettingKey, value: Settings[SettingKey]) => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "SETTINGUPDATE",
      payload: { key, value },
    });
  });

  setHapticSink((hand: HapticHand, pulse: HapticPulse) => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "HAPTIC_PULSE",
      payload: { hand, pulse },
    });
  });

  setFollowReleaseSender(({ space, pair, smoothing }, seq) => {
    if (!state.renderOwnerTarget) return false;
    PostMan.PostMessage({
      target: state.renderOwnerTarget,
      type: "FOLLOWRELEASE",
      payload: { space, pair, seq, smoothing, replyTo: state.id },
    });
    return true;
  });
  setFollowStartSender(({ space, pairSpace }) => {
    if (!state.renderOwnerTarget) return;
    PostMan.PostMessage({
      target: state.renderOwnerTarget,
      type: "FOLLOWSTART",
      payload: { space, pairSpace },
    });
  });

  setExternalSettingsHandler((nextOpen) => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "CHROMEACTION",
      payload: { kind: "settingsOpen", open: nextOpen },
    });
  });

  unregisterWorkspaceActions?.();
  unregisterWorkspaceActions = registerWorkspaceLayoutActions({
    assignOutput: (displayId, outputId) => {
      if (!state.webxrTarget) return;
      PostMan.PostMessage({
        target: state.webxrTarget,
        type: "WORKSPACELAYOUTACTION",
        payload: { kind: "assign", displayId, outputId },
      });
    },
    addOutput: (outputId) => {
      if (!state.webxrTarget) return;
      PostMan.PostMessage({
        target: state.webxrTarget,
        type: "WORKSPACELAYOUTACTION",
        payload: { kind: "add", outputId },
      });
    },
    saveSlot: (slot) => {
      if (!state.webxrTarget) return;
      PostMan.PostMessage({
        target: state.webxrTarget,
        type: "WORKSPACELAYOUTACTION",
        payload: { kind: "save", slot },
      });
    },
    loadSlot: (slot) => {
      if (!state.webxrTarget) return;
      PostMan.PostMessage({
        target: state.webxrTarget,
        type: "WORKSPACELAYOUTACTION",
        payload: { kind: "load", slot },
      });
    },
    getGraph: () => ({
      nodes: {},
      hitboxes: {},
      nextDisplayOrdinal: 1,
      nextControlOrdinal: 1,
    }),
    editGraph: () => {},
  });

  unsubWindowLayer?.();
  unsubWindowLayer = subscribeWindowLayerVisible(() => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "CHROMEACTION",
      payload: { kind: "windowLayerVisible", visible: getWindowLayerVisible() },
    });
  });

  unsubToolEdit?.();
  unsubToolEdit = subscribeToolEditMode(() => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "CHROMEACTION",
      payload: { kind: "toolEditMode", active: getToolEditMode() },
    });
  });

  unsubRecenter?.();
  unsubRecenter = subscribeLayoutRecenter(() => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "CHROMEACTION",
      payload: { kind: "recenter" },
    });
  });

  unsubToasts?.();
  unsubToasts = toastQueue.subscribe(() => {
    syncToastExpiryTimer();
    uiHost?.wake(2);
  });
  syncToastExpiryTimer();
  scheduleMinuteClockWake();

  if (!r3f) {
    r3f = await createR3FExtractionRoot({
      width: 1024,
      height: 1024,
      camera: { position: [0, 1.5, 0], fov: 90, near: 0.05, far: 100 },
    });
    bridge = new WebXRRaythreeSceneBridge();

    const getCamera = () => r3f?.getCamera() ?? new THREE.PerspectiveCamera();
    hands = {
      left: createHandPointer("left", getCamera),
      right: createHandPointer("right", getCamera),
    };
    setJoystickYReader((hand) => hands?.[hand].joystickY ?? 0);

    r3f.render(<ChromeWristRoot actorId={state.wristMenuActorId} />);
    advance(performance.now());
    await new Promise((resolve) => setTimeout(resolve, 16));
    advance(performance.now());
  }

  if (!uiHost) {
    uiHost = new UiActorHost({
      sourceId: SOURCE_ID,
      ackTarget: state.id,
      getActiveSpringCount: () => getActiveSpringCount() + getActiveFacingFadeCount(),
      stepAndExtract: (nowMs) => {
        if (state.desktopDriven || !r3f || !bridge) return null;
        advance(nowMs);
        const scene = r3f.getScene();
        const camera = r3f.getCamera();
        if (!scene || !camera) return null;
        dummyShadowFrame.frameCount = ++frameSeq;
        return bridge.buildPayload(
          { scene, leftCamera: camera, rightCamera: camera },
          dummyShadowFrame,
        );
      },
      sendPacket: (packet) => {
        if (!state.renderOwnerTarget) return;
        PostMan.PostMessage({
          target: state.renderOwnerTarget,
          type: "WEBXRVIEWFRAMEPACKET",
          payload: packet,
        });
      },
      onRayFocus: (msg) => {
        if (!hands) return;
        if (msg.focused) {
          // Focus updates repeat while the hit moves; only an arrival resets the button gate.
          if (!hands[msg.hand].focused) hands[msg.hand].buttons.focus();
          hands[msg.hand].focused = true;
        } else {
          clearHandPointer(msg.hand);
        }
      },
    });
  }

  state.started = true;
  if (!state.desktopDriven) {
    uiHost.wake(2);
  }
  return { ok: true, sourceId: SOURCE_ID, sleeping: uiHost.isSleeping() };
}

function stop() {
  uiHost?.stop();
  uiHost = null;
  if (hands) {
    hands.left.unregisterHand();
    hands.left.unregisterGrab();
    hands.right.unregisterHand();
    hands.right.unregisterGrab();
    hands = null;
  }
  setJoystickYReader(null);
  setSettingChangeHook(null);
  setHapticSink(null);
  setFollowReleaseSender(null);
  setFollowStartSender(null);
  setExternalSettingsHandler(null);
  unregisterWorkspaceActions?.();
  unregisterWorkspaceActions = null;
  unsubWindowLayer?.();
  unsubWindowLayer = null;
  unsubToolEdit?.();
  unsubToolEdit = null;
  unsubRecenter?.();
  unsubRecenter = null;
  unsubToasts?.();
  unsubToasts = null;
  if (toastExpiryTimer != null) {
    clearInterval(toastExpiryTimer);
    toastExpiryTimer = null;
  }
  if (minuteClockTimer != null) {
    clearTimeout(minuteClockTimer);
    minuteClockTimer = null;
  }
  if (state.renderOwnerTarget) {
    PostMan.PostMessage({
      target: state.renderOwnerTarget,
      type: "REMOVEOVERLAYSOURCE",
      payload: { sourceId: SOURCE_ID },
    });
  }
  r3f?.dispose();
  r3f = null;
  bridge = null;
  state.started = false;
}

const modWristCleanups: Array<() => void> = [];

function syncChromeModWristButtons(items: ModWristButtonSnapshot[]): void {
  while (modWristCleanups.length > 0) modWristCleanups.pop()?.();
  for (const item of items) {
    modWristCleanups.push(
      wristButtons.set({
        id: item.id,
        icon: item.icon,
        tooltip: item.tooltip,
        active: item.active,
        onClick: () => {
          if (!state.webxrTarget) return;
          PostMan.PostMessage({
            target: state.webxrTarget,
            type: "MODWRISTBUTTONCLICK",
            payload: { id: item.id },
          });
        },
      }),
    );
  }
}

new PostMan(
  state,
  {
    __INIT__: () => {},
    __SNAPSHOT__: (_payload: unknown) => ({
      started: state.started,
      payload: state.webxrTarget && state.renderOwnerTarget
        ? {
          webxrTarget: state.webxrTarget,
          renderOwnerTarget: state.renderOwnerTarget,
          wristMenuActorId: state.wristMenuActorId,
          settings: getSettings(),
          workspaceLayout: getWorkspaceLayoutSnapshot(),
          settingsOpen: isSettingsWindowOpen(),
          desktopDriven: state.desktopDriven,
          controllerModels: {
            left: getControllerModel("left"),
            right: getControllerModel("right"),
          },
        }
        : null,
      headMatrix: latestHeadMatrix,
      leftHandMatrix: latestLeftHandMatrix,
      rightHandMatrix: latestRightHandMatrix,
    }),
    __RESTORE__: async (
      snapshot:
        | {
          started?: boolean;
          payload?: StartChromeUiPayload | null;
          headMatrix?: number[] | null;
          leftHandMatrix?: number[] | null;
          rightHandMatrix?: number[] | null;
        }
        | null,
    ) => {
      if (!snapshot?.started || !snapshot.payload) return;
      await start(snapshot.payload);
      if (snapshot.headMatrix || snapshot.leftHandMatrix || snapshot.rightHandMatrix) {
        applyWristPoses({
          headMatrix: snapshot.headMatrix ?? [],
          leftHandMatrix: snapshot.leftHandMatrix ?? null,
          rightHandMatrix: snapshot.rightHandMatrix ?? null,
          desktopDriven: snapshot.payload.desktopDriven,
        });
      }
    },
    STARTCHROMEUI: start,
    SETRENDEROWNER: (payload: { renderOwnerTarget: string | null }) => {
      state.renderOwnerTarget = payload.renderOwnerTarget;
      if (state.renderOwnerTarget) {
        uiHost?.resetTransport(true);
      }
      return { ok: true };
    },
    WRISTPOSES: (poses: WristPosesPayload) => {
      applyWristPoses(poses);
      return { ok: true };
    },
    SYNCSETTINGS: (payload: { key?: SettingKey; value?: unknown; snapshot?: Partial<Settings> }) => {
      if (payload.snapshot) {
        applyRemoteSettingsSnapshot(payload.snapshot);
      } else if (payload.key !== undefined) {
        applyRemoteSetting(payload.key, payload.value as Settings[SettingKey]);
      }
      uiHost?.wake(2);
      return { ok: true };
    },
    SYNCCONTROLLERMODELS: (payload: { left?: string | null; right?: string | null } | null) => {
      if (payload?.left !== undefined) setLaserControllerModel("left", payload.left);
      if (payload?.right !== undefined) setLaserControllerModel("right", payload.right);
      return { ok: true };
    },
    SYNCWORKSPACESTATE: (payload: { layout?: WorkspaceLayoutSnapshot; settingsOpen?: boolean }) => {
      if (payload.layout) publishWorkspaceLayout(payload.layout);
      if (payload.settingsOpen !== undefined) applyExternalSettingsOpen(payload.settingsOpen);
      uiHost?.wake(2);
      return { ok: true };
    },
    SYNCBATTERIES: (readings: BatteryReadings) => {
      batteryStore.publish(readings);
      uiHost?.wake(1);
      return { ok: true };
    },
    PUSHTOAST: (toast: ToastInput) => {
      pushToast(toast);
      uiHost?.wake(2);
      return { ok: true };
    },
    SYNCMODWRISTBUTTONS: (items: ModWristButtonSnapshot[]) => {
      syncChromeModWristButtons(Array.isArray(items) ? items : []);
      uiHost?.wake(2);
      return { ok: true };
    },
    RAYFOCUS: (msg: RayFocusMessage) => {
      uiHost?.handleRayFocus(msg);
      return { ok: true };
    },
    RAYINPUT: (input: ChromeRayInputPayload) => {
      applyRayInput(input);
      return { ok: true };
    },
    WEBXRVIEWFRAMEACK: (payload: { delivery?: SceneDelivery }) => {
      uiHost?.handleAck(payload.delivery);
      return { ok: true };
    },
    FOLLOWRELEASED: (payload: { seq: number; pose: number[] | null }) => {
      settleFollowRelease(payload.seq, payload.pose);
      if (!state.desktopDriven) uiHost?.wake(2);
      return { ok: true };
    },
    GETCHROMEUI: () => ({
      started: state.started,
      wristHand: currentWristHand,
      host: uiHost?.getStats() ?? null,
      facing: { ...lastFacingSample, ageMs: performance.now() - lastFacingSample.at },
      /** Whether each hand's grab pointer holds something (the wrist menu) right now. */
      grabbing: {
        left: hands?.left.grabPointer.getPointerCapture() != null,
        right: hands?.right.grabPointer.getPointerCapture() != null,
      },
      /** What has arrived of each hand's ray. */
      hands: hands && {
        left: { focused: hands.left.focused, triggerDown: hands.left.triggerDown },
        right: { focused: hands.right.focused, triggerDown: hands.right.triggerDown },
      },
    }),
    __SHUTDOWN__: () => {
      stop();
    },
  } as const,
);
