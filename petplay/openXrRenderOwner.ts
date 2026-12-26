/**
 * Render owner for OpenXR runtimes (`--openxr`): the counterpart of `overlayRenderOwner.ts`, in its
 * own process and answering the same messages. It draws the scene packets of `webxr` and the UI
 * actors into one stereo layer of an OpenXR overlay session, and sends the head and controllers
 * the runtime tracks back to `webxr` (`OPENXRINPUT`), which has no tracking of its own here.
 *
 * It waits for a runtime with a connected headset, and starts over when the session ends.
 * Prototype: see `markdown/openxr/README.md` for what it does not do yet.
 */
import { ScenePointerSmoother } from "../classes/pointerRaySmoothing.ts";
import { actorState, PostMan } from "../submodules/stageforge/mod.ts";
import * as THREE from "three";
import {
  type OpenXrInput,
  OpenXrOverlaySession,
} from "../classes/openXrOverlaySession.ts";
import { MonadoControl } from "../classes/monadoControl.ts";
import { WebXROverlayRaylib } from "../classes/webxrOverlayRaylib.ts";
import { playspaceFrame } from "../classes/playspaceFrame.ts";
import { RendererCarry } from "../classes/rendererCarry.ts";
import { type CarryPush, epochNowMs } from "../classes/environment/carryPush.ts";
import type { HapticPulse } from "../classes/environment/haptics.ts";
import type { WebXRRaythreeRenderPayload } from "../classes/webxrRaythreeScene.ts";
import {
  OVERLAY_SCENE_WIRE_FORMAT,
  type OverlayScenePacket,
} from "../classes/overlaySceneWire.ts";
import type { SceneDelivery } from "../classes/overlaySceneDelivery.ts";
import { OverlaySceneMultiplexer } from "../classes/overlaySceneMerge.ts";
import {
  type ArbiterHand,
  OverlayRayArbiter,
  rayFocusPosts,
} from "../classes/overlayRayArbiter.ts";
import {
  followFrame,
  followKey,
  type FollowPair,
  type RenderAnchors,
  type RenderAnchorSpace,
  setRenderHandAnchors,
} from "../classes/overlayRenderTracking.ts";
import {
  evaluateWorldOriginMotion,
  transformToHmdMatrix34,
  type WorldOriginMotion,
} from "../classes/worldOrigin.ts";
import { type OverlayTint, setOverlayTint } from "../classes/overlayTint.ts";
import { wait } from "../classes/utils.ts";

/** How often to look for a runtime with a headset while there is none. */
const RUNTIME_RETRY_MS = 3000;
const STATUS_INTERVAL_MS = 500;
const BATTERY_INTERVAL_MS = 30_000;
/** `webxr` repeats a block every second; without that the game gets its input back. */
const INPUT_BLOCK_EXPIRY_MS = 3000;

const carry = new RendererCarry();
const state = actorState({
  name: "openxr_renderer",
  running: false,
  stopRequested: false,
  webxrTarget: null as string | null,
  /** Set by `webxr` once it knows the headset (`OPENXRVIEWS`); no layer is shown before that. */
  eyeSize: null as number | null,
  error: null as string | null,
  /** Why there is no session, while waiting for a runtime. */
  waitingFor: null as string | null,
  session: null as Record<string, unknown> | null,
  presentMode: "projection",
  nativePanels: false,
  receivedScenes: 0,
  renderFrameId: 0,
  publishedFrames: 0,
  trackingInvalid: 0,
  gameInputBlocked: false,
  /** Smoothed milliseconds per phase of a frame, and between frames. */
  timings: { frame: 0, wait: 0, input: 0, render: 0, submit: 0 },
  renderedAnchors: {} as Record<string, number[]>,
});

let loop: Promise<void> | null = null;
let session: OpenXrOverlaySession | null = null;
let renderer: WebXROverlayRaylib | null = null;
let sceneMux = new OverlaySceneMultiplexer();
let rayArbiter = new OverlayRayArbiter();
const scenePointers = new ScenePointerSmoother();
let receivedAt = 0;
let monado: MonadoControl | null = null;
let inputBlockedAt = 0;
/** `petplay/hmd.ts`: gets the head's unpredicted pose every frame. */
let hmdActor: string | null = null;
let worldOrigin: number[][] | null = null;
let worldOriginMotion: WorldOriginMotion | null = null;
const laserOffsets: Record<ArbiterHand, THREE.Matrix4 | null> = { left: null, right: null };

function timed(phase: keyof typeof state.timings, since: number): number {
  const now = performance.now();
  state.timings[phase] += (now - since - state.timings[phase]) * 0.05;
  return now;
}

function blockGameInput(blocked: boolean): void {
  inputBlockedAt = performance.now();
  if (!monado) return;
  monado.setGameInputBlocked(blocked);
  state.gameInputBlocked = blocked;
}

const health = () => ({ ...state, pid: Deno.pid });

function toWebxr(type: string, payload: unknown): void {
  if (state.webxrTarget) PostMan.PostMessage({ target: state.webxrTarget, type, payload });
}

function register(): void {
  toWebxr("REGISTERWEBXRVIEW", {
    actorId: state.id,
    // The label webxr sends a transparent background to.
    label: "projection-renderer",
    wireFormat: OVERLAY_SCENE_WIRE_FORMAT,
    ownsTracking: true,
  });
}

function received(accepted: boolean, delivery?: SceneDelivery, target?: string | null): void {
  if (accepted) {
    receivedAt = performance.now();
    state.receivedScenes++;
  }
  // Always return credit, even for a stale delivery, so the sender never stalls.
  const ackTarget = target ?? state.webxrTarget;
  if (!ackTarget) return;
  PostMan.PostMessage({
    target: ackTarget,
    type: "WEBXRVIEWFRAMEACK",
    payload: { actorId: state.id, delivery },
  });
}

function postRayFocus(changes: Parameters<typeof rayFocusPosts>[0]): void {
  const posts = rayFocusPosts(changes, (id) => sceneMux.ackTargetFor(id), state.webxrTarget);
  for (const { target, payload } of posts) {
    PostMan.PostMessage({ target, type: "RAYFOCUS", payload });
  }
}

new PostMan(
  state,
  {
    __INIT__: () => {},
    __HEALTH__: () => health(),
    /** Hot reload of code a patch cannot carry: webxr starts a new renderer in this one's place. */
    __HOTREPLACE__: () => toWebxr("REPAIRWEBXR", { reason: "hot reload" }),
    SETHMDACTOR: (actor: string | null) => {
      hmdActor = actor || null;
    },
    STARTOVERLAYRENDERER: (options: { webxrTarget?: string; playspaceAnchor?: number[] | null }) => {
      if (loop) throw new Error("Renderer already started; stop it before reconfiguration");
      state.webxrTarget = options.webxrTarget ?? null;
      state.stopRequested = false;
      state.error = null;
      state.eyeSize = null;
      playspaceFrame.setAnchor(options.playspaceAnchor ?? null);
      sceneMux = new OverlaySceneMultiplexer();
      rayArbiter = new OverlayRayArbiter();
      loop = run()
        .catch((error) => {
          state.error = String(error);
          console.error("[openxr_renderer]", error);
        })
        .finally(() => {
          loop = null;
          state.running = false;
          toWebxr("OPENXRINPUT", null);
          toWebxr("OVERLAYRENDERSTATUS", { actorId: state.id, status: health() });
        });
      return health();
    },
    STOPOVERLAYRENDERER: async () => {
      state.stopRequested = true;
      await loop;
      return health();
    },
    __SHUTDOWN__: async () => {
      state.stopRequested = true;
      await loop;
    },
    WEBXRVIEWFRAME: (payload: WebXRRaythreeRenderPayload) => {
      const result = sceneMux.receiveScene(payload, undefined, state.webxrTarget);
      received(result.accepted, result.delivery, result.ackTarget);
    },
    WEBXRVIEWFRAMEPACKET: (packet: OverlayScenePacket) => {
      const { decoded, result } = sceneMux.receivePacket(packet, state.webxrTarget);
      received(result.accepted && !decoded.stale, result.delivery, result.ackTarget);
    },
    REMOVEOVERLAYSOURCE: ({ sourceId }: { sourceId: string }) => {
      const removed = sceneMux.removeSource(sourceId);
      const changes = rayArbiter.clearSource(sourceId);
      if (changes.length > 0) postRayFocus(changes);
      return { removed, sources: sceneMux.sourceIds() };
    },
    LISTOVERLAYSOURCES: () => ({ sources: sceneMux.sourceIds() }),
    SETRAYGRABLOCK: (payload: { hand: ArbiterHand; sourceId: string | null; from?: string }) => {
      rayArbiter.setGrabLock(payload.hand, payload.sourceId, payload.from);
      return rayArbiter.getSnapshot();
    },
    GETRAYFOCUS: () => rayArbiter.getSnapshot(),
    SETLASEROFFSETS: (payload: Partial<Record<ArbiterHand, number[] | null>> | null) => {
      for (const hand of ["left", "right"] as const) {
        const offset = payload?.[hand];
        laserOffsets[hand] = offset?.length === 16 ? new THREE.Matrix4().fromArray(offset) : null;
      }
      return { ok: true };
    },
    SETEYESIZE: (eyeSize: number) => {
      if (!Number.isInteger(eyeSize) || eyeSize < 64 || eyeSize > 4096) {
        throw new Error(`Invalid eye size ${eyeSize}`);
      }
      state.eyeSize = eyeSize;
      return health();
    },
    SETPLAYSPACEANCHOR: (anchor: number[] | null) => {
      playspaceFrame.setAnchor(anchor);
      return { active: playspaceFrame.active };
    },
    SETWORLDORIGIN: (
      payload: { standing?: number[][] | null; motion?: WorldOriginMotion | null } | null,
    ) => {
      worldOrigin = payload?.standing ?? null;
      worldOriginMotion = payload?.motion ?? null;
      return { known: worldOrigin != null };
    },
    SETOVERLAYTINT: (tint: OverlayTint) => setOverlayTint(tint),
    BLOCKGAMEINPUT: (blocked: boolean) => blockGameInput(blocked === true),
    HAPTIC: ({ hand, pulse }: { hand: ArbiterHand; pulse: HapticPulse }) => {
      session?.vibrate(hand, pulse);
    },
    FOLLOWSTART: (payload: { space: RenderAnchorSpace; pairSpace?: RenderAnchorSpace }) => {
      carry.start(payload.pairSpace ? `${payload.space}+${payload.pairSpace}` : payload.space);
    },
    FOLLOWFREEZEUPDATE: (
      payload: { space: RenderAnchorSpace; pair?: FollowPair; pose: number[] },
    ) => {
      carry.freezeUpdate(followKey(payload.space, payload.pair), payload.pose, performance.now());
    },
    /** See `overlayRenderOwner`'s: a released carry stops, and lands, where it is drawn. */
    FOLLOWRELEASE: (
      payload: {
        space: RenderAnchorSpace;
        pair?: FollowPair;
        seq: number;
        smoothing?: number;
        push?: CarryPush;
      },
    ) => {
      const answer = (pose: number[] | null) =>
        toWebxr("FOLLOWRELEASED", { seq: payload.seq, pose });
      const { pose, deferred } = carry.release(
        followKey(payload.space, payload.pair),
        payload.smoothing,
        () => followFrame(state.renderedAnchors, payload.space, payload.pair)?.elements,
        performance.now(),
        payload.push,
        answer,
      );
      if (!deferred) answer(pose);
    },
    /** No game process, SteamVR quads or presentation modes here. */
    GETSCENEPROCESS: () => 0,
    SETPRESENTMODE: () => health(),
    SETNATIVEPANELS: () => health(),
    /** Blocking readback of the last drawn eye, for tests (row zero is the bottom). */
    READEYE: (eye: "left" | "right") => {
      if (!renderer) throw new Error("Renderer not running");
      const { width, height, data } = renderer.readRenderTargetRgba(eye);
      const path = Deno.makeTempFileSync({ prefix: "petplay-openxr-eye-", suffix: ".rgba" });
      Deno.writeFileSync(path, data);
      return { width, height, path };
    },
  } as const,
);

async function run(): Promise<void> {
  renderer = new WebXROverlayRaylib(64);
  renderer.initialize("PetPlay OpenXR renderer");
  const egl = renderer.getEglBinding();
  if (!egl) {
    renderer.cleanup();
    renderer = null;
    throw new Error("OpenXR needs PetPlay's EGL context, which this OpenGL driver did not provide");
  }
  state.running = true;
  try {
    while (!state.stopRequested) {
      try {
        session = OpenXrOverlaySession.create(egl);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason !== state.waitingFor) {
          console.log(`[openxr_renderer] waiting for an OpenXR runtime and headset: ${reason}`);
          state.waitingFor = reason;
          toWebxr("OVERLAYRENDERSTATUS", { actorId: state.id, status: health() });
        }
        for (let t = 0; t < RUNTIME_RETRY_MS && !state.stopRequested; t += 100) await wait(100);
        continue;
      }
      state.waitingFor = null;
      state.error = null;
      state.session = {
        runtime: session.runtimeName,
        recommended: session.recommended,
        referenceSpace: session.referenceSpace,
        blendMode: session.blendMode,
      };
      console.log("[openxr_renderer] overlay session created:", JSON.stringify(state.session));
      try {
        toWebxr("OPENXRVIEWS", session.recommended);
        monado = MonadoControl.connect();
        // A PetPlay that crashed may have left the game without input.
        blockGameInput(false);
        if (!monado) console.log("[openxr_renderer] no libmonado: clicks also reach the game");
        await runSession(session, renderer);
      } catch (error) {
        // A dying runtime fails whichever call comes next; the next session starts clean.
        state.error = String(error);
        console.error("[openxr_renderer] session failed:", error);
      } finally {
        blockGameInput(false);
        monado?.close();
        monado = null;
        session.destroy();
        session = null;
        state.session = null;
        toWebxr("OPENXRINPUT", null);
      }
      if (!state.stopRequested) await wait(1000);
    }
  } finally {
    toWebxr("UNREGISTERWEBXRVIEW", { actorId: state.id });
    renderer.cleanup();
    renderer = null;
  }
}

async function runSession(session: OpenXrOverlaySession, renderer: WebXROverlayRaylib) {
  // The next frame's wait overlaps this frame's work, as OpenXR intends: waiting only afterwards
  // made every frame that ran long cost a whole extra refresh.
  let nextFrame: ReturnType<OpenXrOverlaySession["waitFrame"]> | null = null;
  try {
    await renderFrames();
  } finally {
    // The session must not be destroyed under a wait.
    await (nextFrame as Promise<unknown> | null)?.catch(() => {});
  }

  async function renderFrames(): Promise<void> {
    let registeredAt = performance.now();
    let statusAt = 0;
    let batteriesAt = -Infinity;
    let epoch: string | null = null;
    let frameErrorLogged = false;
    let frameAt = performance.now();
    register();
    while (!state.stopRequested) {
      const now = performance.now();
      // Re-register while nothing arrives; a scene-worker reload replaces the registry.
      if (now - Math.max(registeredAt, receivedAt) > 5000) {
        register();
        registeredAt = now;
      }
      if (now - statusAt > STATUS_INTERVAL_MS) {
        statusAt = now;
        state.session = { ...state.session, state: session.state, sceneVisible: session.sceneVisible };
        toWebxr("OVERLAYRENDERSTATUS", { actorId: state.id, status: health() });
      }
      if (monado && now - batteriesAt > BATTERY_INTERVAL_MS) {
        batteriesAt = now;
        toWebxr("OPENXRBATTERIES", monado.batteries());
      }
      if (state.gameInputBlocked && now - inputBlockedAt > INPUT_BLOCK_EXPIRY_MS) {
        blockGameInput(false);
      }
      const waitStart = performance.now();
      const frame = await nextFrame;
      nextFrame = null;
      // Polled with no wait outstanding: this may end the session.
      for (const event of session.pollEvents()) {
        console.log(`[openxr_renderer] session: ${event}`);
      }
      if (session.lost) return;
      if (!session.running) {
        await wait(20);
        continue;
      }
      if (!frame) {
        nextFrame = session.waitFrame();
        continue;
      }

      const { displayTime, periodMs, shouldRender } = frame;
      session.beginFrame();
      nextFrame = session.waitFrame();
      let mark = timed("wait", waitStart);
      frameAt = timed("frame", frameAt);
      let layer: Parameters<OpenXrOverlaySession["endFrame"]>[1] = null;
      try {
        const input = session.readInput(displayTime);
        toWebxr("OPENXRINPUT", input);
        if (hmdActor) {
          PostMan.PostMessage({
            target: hmdActor,
            type: "OPENXRHEAD",
            payload: { head: session.locateHeadNow(), hz: 1000 / periodMs },
          });
        }
        const eyes = session.locateEyes(displayTime);
        if (!input || !eyes) state.trackingInvalid++;
        mark = timed("input", mark);
        const scene = sceneMux.current();
        if (input && eyes && shouldRender && scene && state.eyeSize) {
          renderer.setRequestedEyeSize(state.eyeSize);
          const payload = scene.payload;
          if (payload.delivery && payload.delivery.epoch !== epoch) {
            renderer.resetSceneAssets();
            epoch = payload.delivery.epoch;
          }
          placeAnchors(payload, input, Number(displayTime) / 1e6, periodMs);
          renderer.renderRaythreeFrame(payload, {
            skipCombine: true,
            drawDesktopSurfaces: true,
            cameras: {
              leftEyeViewMatrix: eyes[0].viewMatrix,
              rightEyeViewMatrix: eyes[1].viewMatrix,
              leftEyeProjectionMatrix: eyes[0].projectionMatrix,
              rightEyeProjectionMatrix: eyes[1].projectionMatrix,
            },
          });
          sceneMux.markAdopted(scene);
          state.renderFrameId++;
          mark = timed("render", mark);
          const textures = renderer.getEyeTextureHandles();
          if (textures) {
            layer = {
              eyes,
              textures: [textures.left, textures.right],
              size: renderer.getPreferredEyeSize(),
            };
          }
        }
      } catch (error) {
        // The frame has begun, so it must still end: without a layer.
        state.error = String(error);
        if (!frameErrorLogged) console.error("[openxr_renderer] frame failed:", error);
        frameErrorLogged = true;
      }
      session.endFrame(displayTime, layer);
      timed("submit", mark);
      if (layer) state.publishedFrames++;
    }
  }
}

/** Re-poses everything attached to the head, the hands or a grab with this frame's tracking. */
function placeAnchors(
  payload: WebXRRaythreeRenderPayload,
  input: OpenXrInput,
  /** When this frame is shown, on the runtime's clock: smoothing steps by it, evenly. */
  displayMs: number,
  displayPeriodMs: number,
): void {
  const anchors: RenderAnchors = { head: input.head };
  if (worldOrigin) {
    const rows = worldOriginMotion
      ? transformToHmdMatrix34(evaluateWorldOriginMotion(worldOriginMotion, epochNowMs()))
      : worldOrigin.map((row) => [...row]);
    playspaceFrame.poseRowsFromStanding(rows as number[][]);
    const [x, y, z] = rows as number[][];
    anchors["world-origin"] = new THREE.Matrix4().set(
      x![0]!, x![1]!, x![2]!, x![3]!,
      y![0]!, y![1]!, y![2]!, y![3]!,
      z![0]!, z![1]!, z![2]!, z![3]!,
      0, 0, 0, 1,
    ).elements;
  }
  for (const hand of ["left", "right"] as const) {
    const aim = input.hands[hand]?.aim;
    if (aim) setRenderHandAnchors(anchors, hand, aim, payload.renderGripOffsets?.[hand]);
  }
  const nowMs = performance.now();
  carry.resolve(payload, anchors, {
    renderFrame: state.renderFrameId,
    nowMs,
    displayMs,
    displayPeriodMs,
    sceneAgeSeconds: receivedAt > 0 ? Math.min(0.08, (nowMs - receivedAt) / 1000) : 0,
    presentAtMs: epochNowMs() + displayPeriodMs,
  });
  scenePointers.apply(payload, displayMs, state.renderFrameId);
  if (sceneMux.sourceIdSet().size > 1) {
    const rays: RenderAnchors = { ...anchors };
    for (const hand of ["left", "right"] as const) {
      const ray = anchors[`${hand}-ray`];
      const offset = laserOffsets[hand];
      if (ray && offset) {
        rays[`${hand}-ray`] = new THREE.Matrix4().fromArray(Array.from(ray)).multiply(offset)
          .elements;
      }
    }
    const changes = rayArbiter.update(payload, rays, sceneMux.sourceIdSet());
    if (changes.length > 0) postRayFocus(changes);
  }
  for (const [space, matrix] of Object.entries(anchors)) {
    if (matrix) state.renderedAnchors[space] = Array.from(matrix);
  }
}
