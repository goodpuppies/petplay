/**
 * Draws a React Three Fiber scene from any actor into PetPlay's: the reusable form of what
 * `petplay/settingsUi.tsx` and `petplay/chromeUi.tsx` do by hand. The scene runs in the actor's own
 * worker and only its render data goes to the renderer, so a slow or stuck actor does not hold up
 * `webxr`. It sleeps at 0 Hz unless a controller points at it or `wake` is called.
 *
 * Spread `handlers` into the actor's `PostMan`, then `start` and `render`:
 *
 * ```tsx
 * const scene = createSceneSource();
 * new PostMan(actorState({ name: "lamp" }), {
 *   ...scene.handlers,
 *   START: async ({ webxr }) => { await scene.start(webxr, "lamp"); await scene.render(<Lamp />); },
 *   __SHUTDOWN__: () => scene.stop(),
 * });
 * ```
 *
 * Space: the scene is in `webxr`'s room space; put things under {@link WorldSpace} to fix them in
 * the world instead. Pointers: wrap what controllers can point at in {@link RayTarget}.
 */
import React from "react";
import * as THREE from "three";
import { advance, useFrame } from "@react-three/fiber/webgpu";
import { createRayPointer, type Pointer } from "@pmndrs/pointer-events";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import {
  createR3FExtractionRoot,
  type R3FExtractionRoot,
} from "../../submodules/raythree/src/lib.ts";
import { WebXRRaythreeSceneBridge } from "../webxrRaythreeScene.ts";
import type { WebXRShadowFrame } from "../webxrhost.ts";
import type { SceneDelivery } from "../overlaySceneDelivery.ts";
import { RAY_CLICK_MS, rayInputTime } from "../environment/rayClick.ts";
import { FocusButtonGate, type RayFocusMessage, UiActorHost } from "../uiActorHost.ts";
import type { ArbiterHand } from "../overlayRayArbiter.ts";
import { getActiveSpringCount } from "../environment/ui/motion.ts";
import { registerPointerHand, setHapticSink } from "../environment/haptics.ts";
import { registerGrabPointerHand, setJoystickYReader } from "../environment/oneHandScale.ts";
import { setLaserControllerModel } from "../environment/laserOffset.ts";
import {
  setFollowReleaseSender,
  setFollowStartSender,
  settleFollowRelease,
} from "../environment/controllerDeviceFrames.ts";
import { PetplayElement } from "../environment/petplayElement.tsx";
import { applyRemoteSettingsSnapshot } from "../settings.ts";
import type { SceneHost } from "./protocol.ts";

type RayInput = {
  hand: ArbiterHand;
  rayMatrix: number[];
  headMatrix?: number[];
  triggerDown: boolean;
  triggerValue?: number;
  squeezeDown: boolean;
  joystickY?: number;
  origin?: number[] | null;
  /** `rayInputSentAt` */
  sentAt?: number;
};

type Hand = {
  space: THREE.Object3D;
  ray: Pointer;
  grab: Pointer;
  unregister: () => void;
  trigger: { value: number };
  joystickY: number;
  triggerDown: boolean;
  squeezeDown: boolean;
  focused: boolean;
  buttons: FocusButtonGate;
};

const IDENTITY = new THREE.Matrix4();
let host: SceneHost | null = null;
let source = "";

/** World → room (column-major), or null while no world position is known. */
export function sceneOrigin(): ArrayLike<number> | null {
  return host?.origin ?? null;
}

export function sceneHost(): SceneHost | null {
  return host;
}

let wakeSource: ((frames: number) => void) | null = null;
/** Runs at least `frames` frames of this actor's scene, for something that moves by itself. */
export function wakeScene(frames: number): void {
  wakeSource?.(frames);
}

/**
 * Children are placed in the world (metres, right-handed: VRChat's world mirrored in Z). The
 * renderer places them with its own sample of the world's origin, so they stay put while the user
 * walks without this actor doing anything. While no world position is known it is room space.
 */
export function WorldSpace({ children }: { children: React.ReactNode }) {
  const ref = React.useRef<THREE.Group>(null);
  useFrame(() => {
    const group = ref.current;
    if (!group) return;
    const origin = sceneOrigin();
    group.userData.renderTrackingAnchor = origin ? "world-origin" : undefined;
    if (origin) group.matrix.fromArray(origin as number[]);
    else group.matrix.copy(IDENTITY);
    group.matrixWorldNeedsUpdate = true;
  });
  return <group ref={ref} matrixAutoUpdate={false}>{children}</group>;
}

/** Meshes in here take controller rays: the renderer tests each mesh's bounding box. */
export function RayTarget({ children }: { children: React.ReactNode }) {
  const renderProps = React.useMemo(
    () => ({ overlayRole: "stereo" as const, rayVolume: source }),
    [],
  );
  return <PetplayElement renderProps={renderProps}>{children}</PetplayElement>;
}

/** Hands what a component throws to `render`'s caller, so a broken version can be rolled back. */
class Boundary extends React.Component<
  { onError: (error: unknown) => void; children: React.ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Runs once its siblings have mounted. */
function Mounted({ onMount }: { onMount: () => void }) {
  React.useEffect(onMount, [onMount]);
  return null;
}

const shadowFrame = (): WebXRShadowFrame => ({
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
});

const RENDER_TIMEOUT_MS = 4000;

/** One per actor: pointers, haptics and grabs are per worker. */
export function createSceneSource(options: {
  /** The world's origin became known (`before` null) or unknown (`after` null). */
  onOriginKnown?: (before: number[] | null, after: number[] | null) => void;
} = {}) {
  let webxr: string | null = null;
  let root: R3FExtractionRoot | null = null;
  let ui: UiActorHost | null = null;
  let hands: Record<ArbiterHand, Hand> | null = null;
  const bridge = new WebXRRaythreeSceneBridge();
  const frame = shadowFrame();

  const toWebxr = (type: string, payload: unknown) => {
    if (webxr) PostMan.PostMessage({ target: webxr, type, payload });
  };
  const toRenderer = (type: string, payload: unknown): boolean => {
    if (!host?.renderOwner) return false;
    PostMan.PostMessage({ target: host.renderOwner, type, payload });
    return true;
  };
  const lockRay = (hand: ArbiterHand, locked: boolean) =>
    toRenderer("SETRAYGRABLOCK", { hand, sourceId: locked ? source : null, from: source });

  function createHand(hand: ArbiterHand): Hand {
    const space = new THREE.Object3D();
    space.matrixAutoUpdate = false;
    const camera = (() => root?.getCamera()) as unknown as () => THREE.PerspectiveCamera;
    const pointer = (type: string) =>
      createRayPointer(
        camera,
        { current: space },
        { hand },
        { clickThresholdMs: RAY_CLICK_MS },
        type,
      );
    const ray = pointer("ray");
    // Squeeze drags: a `GrabBox` takes them from "grab" pointers.
    const grab = pointer("grab");
    const trigger = { value: 0 };
    const input = {
      handedness: hand,
      gamepad: { buttons: [trigger], axes: [0, 0, 0, 0] },
    } as unknown as XRInputSource;
    const unregisterRay = registerPointerHand(ray.id, hand);
    const unregisterGrab = registerGrabPointerHand(grab, hand, input, "ray");
    return {
      space,
      ray,
      grab,
      unregister: () => {
        unregisterRay();
        unregisterGrab();
      },
      trigger,
      joystickY: 0,
      triggerDown: false,
      squeezeDown: false,
      focused: false,
      buttons: new FocusButtonGate(),
    };
  }

  function applyRay(input: RayInput): void {
    const scene = root?.getScene();
    const camera = root?.getCamera();
    const hand = hands?.[input.hand];
    if (!scene || !hand || (!hand.focused && !hand.squeezeDown)) return;
    if (host && input.origin !== undefined) host.origin = input.origin;
    if (camera && input.headMatrix?.length === 16) {
      camera.matrixAutoUpdate = false;
      camera.matrix.fromArray(input.headMatrix);
      camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
      camera.matrixWorld.copy(camera.matrix);
    }
    hand.space.matrix.fromArray(input.rayMatrix);
    hand.space.matrixWorld.copy(hand.space.matrix);
    hand.space.matrix.decompose(hand.space.position, hand.space.quaternion, hand.space.scale);
    const { trigger, squeeze } = hand.buttons.filter(input.triggerDown, input.squeezeDown);
    hand.trigger.value = trigger ? input.triggerValue ?? 1 : 0;
    hand.joystickY = input.joystickY ?? 0;
    const timeStamp = rayInputTime(input.sentAt);
    hand.ray.move(scene, { timeStamp });
    hand.grab.move(scene, { timeStamp });
    if (trigger && !hand.triggerDown) hand.ray.down({ button: 0, timeStamp });
    else if (!trigger && hand.triggerDown) hand.ray.up({ button: 0, timeStamp });
    if (squeeze && !hand.squeezeDown) {
      lockRay(input.hand, true);
      hand.grab.down({ button: 0, timeStamp });
    } else if (!squeeze && hand.squeezeDown) {
      hand.grab.up({ button: 0, timeStamp });
      lockRay(input.hand, false);
    }
    hand.triggerDown = trigger;
    hand.squeezeDown = squeeze;
    ui?.wake(2);
  }

  function clearHand(id: ArbiterHand): void {
    const hand = hands?.[id];
    if (!hand) return;
    hand.focused = false;
    hand.trigger.value = 0;
    hand.joystickY = 0;
    const timeStamp = performance.now();
    if (hand.triggerDown) hand.ray.up({ button: 0, timeStamp });
    if (hand.squeezeDown) {
      hand.grab.up({ button: 0, timeStamp });
      lockRay(id, false);
    }
    hand.triggerDown = hand.squeezeDown = false;
    hand.ray.exit({ timeStamp });
    hand.grab.exit({ timeStamp });
  }

  function setHost(next: SceneHost): void {
    const before = host;
    host = next;
    applyRemoteSettingsSnapshot(next.settings);
    setLaserControllerModel("left", next.controllerModels.left);
    setLaserControllerModel("right", next.controllerModels.right);
    if (before && (before.origin === null) !== (next.origin === null)) {
      options.onOriginKnown?.(before.origin, next.origin);
    }
    if (before && before.renderOwner !== next.renderOwner) {
      // A new renderer has none of our assets and no ray on us.
      clearHand("left");
      clearHand("right");
      ui?.resetTransport(false);
    }
    ui?.wake(3);
  }

  async function start(webxrActor: string, sourceId: string): Promise<SceneHost> {
    webxr = webxrActor;
    source = sourceId;
    setHost(
      await PostMan.PostMessage({
        target: webxr,
        type: "ADDSCENESOURCE",
        payload: { sourceId, actor: PostMan.defaultInstance.id },
      }, true) as SceneHost,
    );
    setHapticSink((hand, pulse) => toWebxr("HAPTIC_PULSE", { hand, pulse }));
    setFollowReleaseSender(({ space, pair, smoothing }, seq) =>
      toRenderer("FOLLOWRELEASE", {
        space,
        pair,
        seq,
        smoothing,
        replyTo: PostMan.defaultInstance.id,
      })
    );
    setFollowStartSender(({ space, pairSpace }) => {
      toRenderer("FOLLOWSTART", { space, pairSpace });
    });
    root = await createR3FExtractionRoot({
      width: 1024,
      height: 1024,
      camera: { position: [0, 1.5, 0], fov: 90, near: 0.05, far: 100 },
    });
    hands = { left: createHand("left"), right: createHand("right") };
    setJoystickYReader((hand) => hands?.[hand].joystickY ?? 0);
    ui = new UiActorHost({
      sourceId,
      ackTarget: PostMan.defaultInstance.id,
      getActiveSpringCount,
      stepAndExtract: (now) => {
        const scene = root?.getScene();
        const camera = root?.getCamera();
        if (!scene || !camera) return null;
        advance(now);
        if (!host?.renderOwner) return null;
        frame.frameCount++;
        return bridge.buildPayload({ scene, leftCamera: camera, rightCamera: camera }, frame);
      },
      sendPacket: (packet) => {
        toRenderer("WEBXRVIEWFRAMEPACKET", packet);
      },
      onRayFocus: (msg) => {
        const hand = hands?.[msg.hand];
        if (!hand) return;
        if (!msg.focused) return clearHand(msg.hand);
        // Repeated while the hit moves; only an arrival resets the button gate.
        if (!hand.focused) hand.buttons.focus();
        hand.focused = true;
      },
    });
    wakeSource = (frames) => ui?.wake(frames);
    return host!;
  }

  /** Mounts `element` in place of what was there. Rejects if it throws while mounting. */
  async function render(element: React.ReactNode): Promise<void> {
    if (!root || !ui) throw new Error("start the scene source before rendering");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const target = root;
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("the scene did not mount")), RENDER_TIMEOUT_MS);
      target.render(
        <Boundary key={crypto.randomUUID()} onError={reject}>
          {element}
          <Mounted onMount={resolve} />
        </Boundary>,
      );
    }).finally(() => clearTimeout(timer));
    // One frame here, so a `useFrame` that throws rejects too.
    advance(performance.now());
    ui.wake(3);
  }

  function stop(): void {
    if (hands) {
      clearHand("left");
      clearHand("right");
      hands.left.unregister();
      hands.right.unregister();
      hands = null;
    }
    ui?.stop();
    ui = null;
    toWebxr("REMOVESCENESOURCE", { sourceId: source });
    setJoystickYReader(null);
    setHapticSink(null);
    setFollowReleaseSender(null);
    setFollowStartSender(null);
    root?.dispose();
    root = null;
    webxr = null;
    host = null;
  }

  return {
    start,
    render,
    stop,
    /** Runs at least `frames` frames; needed after anything changes that no ray caused. */
    wake: (frames = 2) => ui?.wake(frames),
    stats: () => ui?.getStats() ?? null,
    scene: () => root?.getScene() ?? null,
    handlers: {
      SCENEHOST: (next: SceneHost) => setHost(next),
      RAYFOCUS: (msg: RayFocusMessage) => ui?.handleRayFocus(msg),
      RAYINPUT: (input: RayInput) => applyRay(input),
      WEBXRVIEWFRAMEACK: (payload: { delivery?: SceneDelivery }) => ui?.handleAck(payload.delivery),
      FOLLOWRELEASED: (payload: { seq: number; pose: number[] | null }) => {
        settleFollowRelease(payload.seq, payload.pose);
        ui?.wake(3);
      },
    },
  };
}
