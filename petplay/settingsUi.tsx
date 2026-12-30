/**
 * Dedicated Settings UI actor (`sourceId: "settings"`).
 *
 * Booted eagerly alongside `overlayRenderOwner` during PetPlay startup so the heavy
 * 179-Content / 436-Component `SettingsWindowOverlay` tree pre-warms Yoga + MSDF text
 * off-thread at boot, then sleeps at 0 Hz (zero timers, zero allocations) whenever closed
 * or unhovered with no active springs.
 *
 * Publishes compact `OverlayScenePacket`s to `overlayRenderOwner` via `UiActorHost` and
 * receives `RAYFOCUS` + `RAYINPUT` only while a controller ray is focused on it.
 */
import React from "react";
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
  applyRemoteSetting,
  applyRemoteSettingsSnapshot,
  getSettings,
  setSettingChangeHook,
  type SettingKey,
  type Settings,
} from "../classes/settings.ts";
import {
  type HapticHand,
  type HapticPulse,
  registerPointerHand,
  setHapticSink,
} from "../classes/environment/haptics.ts";
import {
  applyExternalSettingsOpen,
  getExternalSettingsHeadPose,
  setExternalSettingsHeadPose,
  type SettingsHeadPose,
} from "../classes/environment/settingsWindowStore.ts";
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
import { SettingsWindowOverlay } from "../classes/environment/settingsWindowOverlay.tsx";
import { settingsIndex } from "../classes/environment/ui/settingsSearch.ts";
import {
  deliverTextKey,
  loseTextInput,
  setTextInputHost,
} from "../classes/environment/ui/textInput.ts";
import type { KeyboardLogicEvent } from "../classes/environment/keyboard/types.ts";
import { modTargetHandlers } from "../classes/mods/modTargets.ts";
import { setToastForwarder } from "../classes/environment/toastStore.ts";
import { getControllerModel, setLaserControllerModel } from "../classes/environment/laserOffset.ts";
import {
  setFollowReleaseSender,
  setFollowStartSender,
  settleFollowRelease,
} from "../classes/environment/controllerDeviceFrames.ts";

const SOURCE_ID = "settings";

export type StartSettingsUiPayload = {
  webxrTarget: string;
  renderOwnerTarget: string;
  settings?: Partial<Settings>;
  workspaceLayout?: WorkspaceLayoutSnapshot;
  controllerModels?: { left?: string | null; right?: string | null };
};

export type RayInputPayload = {
  hand: ArbiterHand;
  rayMatrix: number[];
  headMatrix?: number[];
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
  name: "settings_ui",
  started: false,
  open: false,
  webxrTarget: null as string | null,
  renderOwnerTarget: null as string | null,
});

let r3f: R3FExtractionRoot | null = null;
let bridge: WebXRRaythreeSceneBridge | null = null;
let uiHost: UiActorHost | null = null;
let frameSeq = 0;
let hands: Record<ArbiterHand, HandPointer> | null = null;
let unregisterWorkspaceActions: (() => void) | null = null;
let unsubscribeIndex: (() => void) | null = null;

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

function notifyClosedToWebxr(): void {
  state.open = false;
  applyExternalSettingsOpen(false);
  uiHost?.resetTransport(false);
  if (state.renderOwnerTarget) {
    PostMan.PostMessage({
      target: state.renderOwnerTarget,
      type: "REMOVEOVERLAYSOURCE",
      payload: { sourceId: SOURCE_ID },
    });
  }
  if (state.webxrTarget) {
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "SETTINGSCLOSED",
      payload: {},
    });
  }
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
  const rayPointer = createRayPointer(
    getCamera as unknown as () => THREE.PerspectiveCamera,
    { current: space },
    { hand },
    { clickThresholdMs: RAY_CLICK_MS },
    "ray",
  );
  // Separate "grab" pointer for squeeze drags (`GrabBox.grabFilter` rejects `pointerType === "ray"`).
  const grabPointer = createRayPointer(
    getCamera as unknown as () => THREE.PerspectiveCamera,
    { current: space },
    { hand },
    { clickThresholdMs: RAY_CLICK_MS },
    "grab",
  );
  const unregisterHand = registerPointerHand(rayPointer.id, hand);
  const triggerButton = { value: 0 };
  const syntheticInputSource = {
    handedness: hand,
    gamepad: { buttons: [triggerButton], axes: [0, 0, 0, 0] },
  } as unknown as XRInputSource;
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

function applyHeadMatrixToCamera(headMatrix: number[] | undefined): void {
  if (!r3f || !headMatrix || headMatrix.length < 16) return;
  const camera = r3f.getCamera();
  if (!camera) return;
  camera.matrixAutoUpdate = false;
  camera.matrix.fromArray(headMatrix);
  camera.matrixWorld.copy(camera.matrix);
  camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
}

function applyHeadPoseToCamera(headPose: SettingsHeadPose | null | undefined): void {
  if (!r3f || !headPose) return;
  const camera = r3f.getCamera();
  if (!camera) return;
  camera.matrixAutoUpdate = false;
  camera.position.set(headPose.position[0], headPose.position[1], headPose.position[2]);
  camera.quaternion.set(
    headPose.quaternion[0],
    headPose.quaternion[1],
    headPose.quaternion[2],
    headPose.quaternion[3],
  );
  camera.scale.set(1, 1, 1);
  camera.updateMatrix();
  camera.matrixWorld.copy(camera.matrix);
}

/** The Settings window's world position and scale, for playtests (`GETSETTINGSUI`). */
function settingsWindowPose(): { position: number[]; scale: number } | null {
  let found: THREE.Object3D | null = null;
  r3f?.getScene()?.traverse((object) => {
    if (found == null && object.userData.settingsWindowOverlay === true) found = object;
  });
  if (found == null) return null;
  const node = found as THREE.Object3D;
  node.updateWorldMatrix(true, false);
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  node.matrixWorld.decompose(position, new THREE.Quaternion(), scale);
  return { position: position.toArray(), scale: scale.x };
}

function applyRayInput(input: RayInputPayload): void {
  if (!hands || !r3f || !state.open) return;
  const scene = r3f.getScene();
  if (!scene) return;
  const hp = hands[input.hand];
  if (!hp.focused && !hp.squeezeDown) return;

  applyHeadMatrixToCamera(input.headMatrix);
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

  // Move both pointers so GrabBox's grabPointer sees intersections when squeeze is pressed.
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

async function start(payload: StartSettingsUiPayload) {
  state.webxrTarget = payload.webxrTarget;
  state.renderOwnerTarget = payload.renderOwnerTarget;
  // Toasts from the Settings window (updates, the notification test) show on the wrist stack,
  // which webxr forwards to.
  setToastForwarder((toast) => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({ target: state.webxrTarget, type: "PUSHTOAST", payload: toast });
  });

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

  setSettingChangeHook((key: SettingKey, value: Settings[SettingKey]) => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "SETTINGUPDATE",
      payload: { key, value },
    });
  });

  // The VR keyboard is in webxr; its keys come back as TEXTKEY.
  setTextInputHost((active) => {
    if (!state.webxrTarget) return;
    PostMan.PostMessage({
      target: state.webxrTarget,
      type: "SETTINGSTEXTINPUT",
      payload: { active },
    });
  });
  // Search results grow and found settings light up without a ray or a key to wake for.
  unsubscribeIndex?.();
  unsubscribeIndex = settingsIndex.subscribe(() => {
    if (state.open) uiHost?.wake(3);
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

    // Eagerly warm-mount SettingsWindowOverlay (visible=false) during VR boot so Yoga + MSDF
    // text geometry compile off-thread before the user ever clicks Settings.
    r3f.render(
      <SettingsWindowOverlay
        eagerMount
        isHostActor
        onDismiss={notifyClosedToWebxr}
      />,
    );
    // Step 2 warm-up ticks so React effects + uikit layout finish, then sleep at 0 Hz.
    advance(performance.now());
    await new Promise((resolve) => setTimeout(resolve, 16));
    advance(performance.now());
  }

  if (!uiHost) {
    uiHost = new UiActorHost({
      sourceId: SOURCE_ID,
      ackTarget: state.id,
      getActiveSpringCount,
      stepAndExtract: (nowMs) => {
        if (!r3f || !bridge || !state.open) return null;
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
  setTextInputHost(null);
  unsubscribeIndex?.();
  unsubscribeIndex = null;
  setHapticSink(null);
  setFollowReleaseSender(null);
  setFollowStartSender(null);
  unregisterWorkspaceActions?.();
  unregisterWorkspaceActions = null;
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
  state.open = false;
}

new PostMan(
  state,
  {
    // Mods: pages the shell (`webxr`) forwards, and mod code loaded into this worker.
    ...modTargetHandlers,
    __INIT__: () => {},
    __SNAPSHOT__: (_payload: unknown) => ({
      started: state.started,
      open: state.open,
      headPose: getExternalSettingsHeadPose(),
      payload: state.webxrTarget && state.renderOwnerTarget
        ? {
          webxrTarget: state.webxrTarget,
          renderOwnerTarget: state.renderOwnerTarget,
          settings: getSettings(),
          workspaceLayout: getWorkspaceLayoutSnapshot(),
          controllerModels: {
            left: getControllerModel("left"),
            right: getControllerModel("right"),
          },
        }
        : null,
    }),
    __RESTORE__: async (
      snapshot:
        | {
          started?: boolean;
          open?: boolean;
          headPose?: SettingsHeadPose | null;
          payload?: StartSettingsUiPayload | null;
        }
        | null,
    ) => {
      if (!snapshot?.started || !snapshot.payload) return;
      await start(snapshot.payload);
      if (snapshot.headPose) {
        setExternalSettingsHeadPose(snapshot.headPose);
        applyHeadPoseToCamera(snapshot.headPose);
      }
      if (snapshot.open) {
        state.open = true;
        applyExternalSettingsOpen(true);
        uiHost?.wake(3);
      }
    },
    STARTSETTINGSUI: start,
    SETRENDEROWNER: (payload: { renderOwnerTarget: string | null }) => {
      state.renderOwnerTarget = payload.renderOwnerTarget;
      if (state.renderOwnerTarget) {
        uiHost?.resetTransport(state.open);
      }
      return { ok: true };
    },
    SETSETTINGSOPEN: (payload: { open: boolean; headPose?: SettingsHeadPose | null }) => {
      if (payload.headPose) {
        setExternalSettingsHeadPose(payload.headPose);
        applyHeadPoseToCamera(payload.headPose);
      }
      state.open = payload.open;
      applyExternalSettingsOpen(payload.open);
      if (payload.open) {
        uiHost?.wake(3);
      } else {
        clearHandPointer("left");
        clearHandPointer("right");
        uiHost?.resetTransport(false);
        if (state.renderOwnerTarget) {
          PostMan.PostMessage({
            target: state.renderOwnerTarget,
            type: "REMOVEOVERLAYSOURCE",
            payload: { sourceId: SOURCE_ID },
          });
        }
      }
      return { open: state.open };
    },
    SYNCSETTINGS: (payload: { key?: SettingKey; value?: unknown; snapshot?: Partial<Settings> }) => {
      if (payload.snapshot) {
        applyRemoteSettingsSnapshot(payload.snapshot);
      } else if (payload.key !== undefined) {
        applyRemoteSetting(payload.key, payload.value as Settings[SettingKey]);
      }
      if (state.open) uiHost?.wake(2);
      return { ok: true };
    },
    SYNCCONTROLLERMODELS: (payload: { left?: string | null; right?: string | null } | null) => {
      if (payload?.left !== undefined) setLaserControllerModel("left", payload.left);
      if (payload?.right !== undefined) setLaserControllerModel("right", payload.right);
      return { ok: true };
    },
    SYNCWORKSPACESTATE: (payload: { layout?: WorkspaceLayoutSnapshot }) => {
      if (payload.layout) {
        publishWorkspaceLayout(payload.layout);
        if (state.open) uiHost?.wake(2);
      }
      return { ok: true };
    },
    TEXTKEY: (event: KeyboardLogicEvent) => {
      deliverTextKey(event);
      if (state.open) uiHost?.wake(3);
      return { ok: true };
    },
    /** A display was clicked: the keyboard types there now. */
    TEXTLOST: () => {
      loseTextInput();
      if (state.open) uiHost?.wake(3);
      return { ok: true };
    },
    RAYFOCUS: (msg: RayFocusMessage) => {
      uiHost?.handleRayFocus(msg);
      return { ok: true };
    },
    RAYINPUT: (input: RayInputPayload) => {
      applyRayInput(input);
      return { ok: true };
    },
    WEBXRVIEWFRAMEACK: (payload: { delivery?: SceneDelivery }) => {
      uiHost?.handleAck(payload.delivery);
      return { ok: true };
    },
    FOLLOWRELEASED: (payload: { seq: number; pose: number[] | null }) => {
      settleFollowRelease(payload.seq, payload.pose);
      if (state.open) uiHost?.wake(2);
      return { ok: true };
    },
    GETSETTINGSUI: () => ({
      started: state.started,
      open: state.open,
      window: settingsWindowPose(),
      host: uiHost?.getStats() ?? null,
      hands: hands
        ? {
          left: {
            focused: hands.left.focused,
            triggerDown: hands.left.triggerDown,
            squeezeDown: hands.left.squeezeDown,
            joystickY: hands.left.joystickY,
            grabId: hands.left.grabPointer.id,
            grabCaptured: hands.left.grabPointer.getPointerCapture() != null,
            grabHitDist: hands.left.grabPointer.getIntersection()?.distance ?? null,
          },
          right: {
            focused: hands.right.focused,
            triggerDown: hands.right.triggerDown,
            squeezeDown: hands.right.squeezeDown,
            joystickY: hands.right.joystickY,
            grabId: hands.right.grabPointer.id,
            grabCaptured: hands.right.grabPointer.getPointerCapture() != null,
            grabHitDist: hands.right.grabPointer.getIntersection()?.distance ?? null,
          },
        }
        : null,
    }),
    __SHUTDOWN__: () => {
      stop();
    },
  } as const,
);
