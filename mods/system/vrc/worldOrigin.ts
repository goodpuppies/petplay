/**
 * VRChat's world origin in the user's room (was `petplay/VRCOrigin.ts`): fits the avatar-root
 * samples from the OSC link (`oscLink.ts`) and the head position into where VRChat's world sits,
 * and sends it to `webxr` (`WORLDORIGIN`), which places shared content there and goes back to room
 * space when this actor leaves. It draws an overlay, so the link creates it while SteamVR is
 * attached and stops it before SteamVR is released.
 */
import {
  EYE_HEIGHT_PER_PLAYER_HEIGHT,
  readVrchatPlayerHeight,
} from "../../../classes/vrchatDepth/vrchatScale.ts";
import { ActorId, actorState, PostMan } from "../../../submodules/stageforge/mod.ts";
import { tempFile, wait } from "../../../classes/utils.ts";
import * as OpenVR from "../../../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { P } from "../../../submodules/OpenVR_TS_Bindings_Deno/pointers.ts";
import { getPetplayLogger, initLogging } from "../../../classes/logging.ts";

initLogging({ actor: "origin" });
const log = getPetplayLogger("origin");
import { VrcLogWatcher } from "./logParser.ts";
import { DEFAULT_VRC_JUMP } from "./origin/jumpModel.ts";
import { DEFAULT_VRC_WALK, VrcWorldLocomotionStore } from "./origin/locomotion.ts";
import {
  getOverlayTransformAbsolute,
  setOverlayTransformAbsolute,
} from "../../../classes/openvrTransform.ts";
import {
  decodeVrcOriginPose,
  type Vec3,
  type VrcOriginSource,
  type VrcOriginWorldPose,
} from "./origin/codec.ts";
import {
  type Matrix34Tuple,
  normalizeAngleRad,
  rotateYawRH,
  type WorldOriginMotion,
  type WorldToStandingTransform,
} from "../../../classes/worldOrigin.ts";
import {
  unityWorldPointToStanding,
  unityWorldPositionToRightHanded,
  VrcOriginRoomLock,
  type VrcOriginRoomLockMode,
  type VrcOriginSample,
  VrcOriginSolver,
  VrcRootPredictor,
} from "./origin/solver.ts";

const ACTIVE_POLL_MS = 11;
const IDLE_POLL_MS = 250;

const state = actorState({
  origin: null as OpenVR.HmdMatrix34 | null,
  transform: null as WorldToStandingTransform | null,
  /** The solver's unlocked estimate; `transform` is what the room lock publishes. */
  rawTransform: null as WorldToStandingTransform | null,
  lockMode: null as VrcOriginRoomLockMode | null,
  lockErrorMeters: 0,
  lockBreakCount: 0,
  worldPose: null as VrcOriginWorldPose | null,
  originSource: null as VrcOriginSource | null,
  name: "origin",
  vrc: "",
  hmd: "",
  running: false,
  showMarker: false,
  overlayClass: null as OpenVR.IVROverlay | null,
  overlayHandle: 0n as OpenVR.OverlayHandle,
  overlayerror: OpenVR.OverlayError.VROverlayError_None,
  originChangeCount: 0,
  overlays: [] as string[],
  /**
   * Standing metres per VRChat world metre. VRChat scales the playspace so the player's real eye
   * height becomes the avatar's, so a world metre is `realEyeHeight / avatarEyeHeight` real
   * metres. Null until both are known (then the solver uses 1).
   */
  worldScale: null as { scale: number; realEyeHeight: number; avatarEyeHeight: number } | null,
});

/** Polled HMD poses: `[epochMs, x, y, z, yawRad, speed]`, for locomotion analysis (`GETHMDTRACE`). */
const hmdTrace: [number, number, number, number, number, number][] = [];
const HMD_TRACE_MAX = 60_000;

let solver = new VrcOriginSolver();

/**
 * VRChat's avatar eye height is polled (cheap; it changes with avatar switches and scaling); the
 * player's real eye height comes from VRChat's `PlayerHeight` setting, read at start and on each
 * avatar change (`vrchatScale.ts`).
 */
const WORLD_SCALE_POLL_MS = 500;
/**
 * Head height over real eye height (VRChat's `Upright`) above which VRChat moves at standing
 * speed. The live client crouches somewhere around 0.65-0.7 (ClientSim: 0.57); this keeps margin.
 */
const STANDING_MIN_UPRIGHT = 0.75;
let realEyeHeight: number | null = null;
let realEyeHeightRead: Promise<void> | null = null;
let worldScalePolledAt = -Infinity;
let worldScaleInflight = false;

function rereadRealEyeHeight(): void {
  realEyeHeightRead = readVrchatPlayerHeight().then((height) => {
    if (height != null && height > 0) realEyeHeight = height * EYE_HEIGHT_PER_PLAYER_HEIGHT;
  });
}

function updateWorldScale(): void {
  const now = performance.now();
  if (worldScaleInflight || now - worldScalePolledAt < WORLD_SCALE_POLL_MS) return;
  worldScalePolledAt = now;
  worldScaleInflight = true;
  if (!realEyeHeightRead || realEyeHeight == null) rereadRealEyeHeight();
  Promise.all([
    realEyeHeightRead,
    withTimeout(
      PostMan.PostMessage({ target: state.vrc, type: "GETAVATARHEIGHT", payload: null }, true),
    ),
  ])
    .then(([, reply]) => {
      const eyeHeight = (reply as { eyeHeight?: number | null } | null)?.eyeHeight;
      if (!eyeHeight || eyeHeight <= 0 || realEyeHeight == null) return;
      const scale = realEyeHeight / eyeHeight;
      const previous = state.worldScale?.scale;
      state.worldScale = { scale, realEyeHeight, avatarEyeHeight: eyeHeight };
      if (previous == null || Math.abs(scale / previous - 1) > 1e-3) {
        log.info("world scale {scale} (real eye {realEyeHeight} m, avatar eye {avatarEyeHeight} m)", {
          scale: Number(scale.toFixed(4)),
          realEyeHeight: Number(realEyeHeight.toFixed(3)),
          avatarEyeHeight: Number(eyeHeight.toFixed(3)),
        });
      }
    })
    .catch(() => {/* the OSC actor is reloading or predates GETAVATARHEIGHT; retried */})
    .finally(() => worldScaleInflight = false);
}
let roomLock = new VrcOriginRoomLock();
let predictor = new VrcRootPredictor();
type SticksPayload = {
  t: number;
  left: [number, number];
  right: [number, number];
  blocked: { left: boolean; right: boolean };
  /** Right A clicked (VRChat's jump). */
  jump?: boolean;
};
let latestSticks: SticksPayload | null = null;
/**
 * The sticks as VRChat sees them. While PetPlay holds a hand's input VRChat keeps the last value
 * it saw before the hold (measured: a turn held when PetPlay takes focus keeps spinning until it
 * lets go, and a stick pushed during the hold does nothing).
 */
const vrcSticks: { left: [number, number]; right: [number, number] } = {
  left: [0, 0],
  right: [0, 0],
};
/** Right A (jump) as VRChat sees it: frozen like the sticks while PetPlay holds the right hand. */
let vrcJump = false;
/**
 * Airborne: VRChat moves the player (and its playspace, so the world shifts against the room)
 * through a jump, with sticks idle or not. A jump press counts at once, before samples show it;
 * then the root's vertical speed keeps it airborne until the landing, plus `AIRBORNE_HOLD_MS`
 * (the apex has no vertical speed for a moment).
 */
const AIRBORNE_VERTICAL_SPEED = 0.15;
const AIRBORNE_HOLD_MS = 200;
let airborneUntil = 0;

/** The VRChat world (from its log) and what PetPlay learned about moving in it. */
const worldLocomotion = new VrcWorldLocomotionStore();
const vrcLog = new VrcLogWatcher();
const WORLD_POLL_MS = 2000;
let worldPolledAt = 0;
let worldId: string | null = null;
/** The predictor the current world's parameters were given to (it is recreated on start). */
let worldAppliedTo: VrcRootPredictor | null = null;

function syncWorldLocomotion(nowMs: number): void {
  if (nowMs - worldPolledAt >= WORLD_POLL_MS) {
    worldPolledAt = nowMs;
    try {
      vrcLog.poll();
    } catch {
      // The log is optional: without it everything runs on defaults.
    }
    const id = vrcLog.state.instanceId?.split(":")[0] ?? null;
    if (id !== worldId) {
      worldId = id;
      worldAppliedTo = null;
    }
  }
  if (worldAppliedTo === predictor) return;
  worldAppliedTo = predictor;
  const learned = worldId ? worldLocomotion.get(worldId) : undefined;
  predictor.jump.cancel();
  predictor.jump.params = { ...(learned?.jump ?? DEFAULT_VRC_JUMP) };
  predictor.walk = { ...(learned?.walk ?? DEFAULT_VRC_WALK) };
  const forWorld = worldId;
  predictor.jump.onLearned = (params) => {
    if (forWorld) worldLocomotion.setJump(forWorld, params);
  };
  predictor.onWalkLearned = (params) => {
    if (forWorld) worldLocomotion.setWalk(forWorld, params);
  };
}
/** Received stick states, for locomotion analysis (`GETSTICKTRACE`). */
const stickTrace: SticksPayload[] = [];
const STICK_TRACE_MAX = 30_000;
/** Older stick state than this (ms) counts as unknown. */
const STICKS_STALE_MS = 300;
let lastHeadYawRate = 0;

/** Arrival time of the newest sample taken from the camera actor's `GETORIGINSAMPLES`. */
let newestSampleAt = 0;
let loopGeneration = 0;
/** Counts `resetOriginEstimate`, so a poll that was waiting meanwhile drops what it read. */
let estimateGeneration = 0;
/**
 * How long after an avatar change the overlays keep the old origin: another avatar with GPS sends
 * a position well within it, and screens shared in the world stay up. Without one the world is
 * taken away, and shared screens are only feeds.
 */
const ORIGIN_WITHDRAW_MS = 3_000;
/** When to tell the overlays there is no origin, unless one is solved first. */
let withdrawOriginAt: number | null = null;
/** The `IVROverlay` pointer `INITOVROVERLAY` gave, kept so a reload can rebuild `overlayClass`. */
let overlayPointer: string | null = null;
let lastStart: { name: string; texture: string; showMarker: boolean } | null = null;

type OriginSnapshot = {
  vrc: string;
  hmd: string;
  overlays: string[];
  overlayPointer: string | null;
  start: { name: string; texture: string; showMarker: boolean } | null;
};

new PostMan(
  state,
  {
    __INIT__: (_payload: void) => {},
    /** Wiring only: a reload re-solves the origin from the next OSC sample. */
    __SNAPSHOT__: (_payload: unknown): OriginSnapshot => ({
      vrc: state.vrc,
      hmd: state.hmd,
      overlays: [...state.overlays],
      overlayPointer,
      start: state.running ? lastStart : null,
    }),
    __RESTORE__: (payload: OriginSnapshot | null) => {
      if (!payload) return;
      state.vrc = payload.vrc;
      state.hmd = payload.hmd;
      watchAvatar();
      state.overlays = [...payload.overlays];
      if (payload.overlayPointer) {
        overlayPointer = payload.overlayPointer;
        state.overlayClass = new OpenVR.IVROverlay(
          Deno.UnsafePointer.create(BigInt(payload.overlayPointer)),
        );
      }
      // The overlays may still have the origin from before the reload.
      withdrawOriginAt = performance.now() + ORIGIN_WITHDRAW_MS;
      if (payload.start) main(payload.start.name, payload.start.texture, payload.start.showMarker);
    },
    __SHUTDOWN__: (_payload: unknown) => {
      return stopOrigin();
    },
    __HEALTH__: (_payload: unknown) => {
      return {
        running: state.running,
        showMarker: state.showMarker,
        overlayReady: state.overlayClass != null,
        overlayHandleActive: state.overlayHandle !== 0n,
        assignedVrc: state.vrc !== "",
        assignedHmd: state.hmd !== "",
        hasOrigin: state.origin != null,
        originSource: state.originSource,
        worldPose: state.worldPose,
        transform: state.transform,
        rawTransform: state.rawTransform,
        lockMode: state.lockMode,
        lockErrorMeters: state.lockErrorMeters,
        lockBreakCount: state.lockBreakCount,
        turnGain: predictor.turnGain(),
        sticks: latestSticks
          ? { ...latestSticks, ageMs: performance.timeOrigin + performance.now() - latestSticks.t }
          : null,
        vrcSticks,
        vrcJump,
        airborne: performance.timeOrigin + performance.now() < airborneUntil,
        worldId,
        jumpModel: { ...predictor.jump.params, active: predictor.jump.active },
        walkModel: { ...predictor.walk },
        overlayCount: state.overlays.length,
        originChangeCount: state.originChangeCount,
      };
    },
    /** The VRChat mod's OSC link (`mods/system/vrc/oscLink.ts`); dropped again when it leaves. */
    ASSIGNVRC: (payload: string) => {
      state.vrc = payload;
      state.addressBook.add(payload as ActorId);
      watchAvatar();
    },
    __CONTACTREMOVED__: (contact: string) => {
      // The VRChat mod was turned off: idle until a link assigns itself again.
      if (contact === state.vrc) state.vrc = "";
    },
    /** VRChat switched avatar: the old avatar's pose and its prediction no longer apply. */
    AVATARCHANGED: (_payload: { avatarId: string }) => {
      resetOriginEstimate();
      rereadRealEyeHeight();
      return true;
    },
    ASSIGNHMD: (payload: string) => {
      state.hmd = payload;
    },
    ADDADDRESS: (payload: ActorId) => {
      state.addressBook.add(payload);
    },
    /**
     * Controller sticks from webxr (`pushSticksToVrcOrigin`), ~every 15 ms while they change and
     * every 100 ms otherwise. A hand PetPlay UI holds keeps its last value in VRChat (`vrcSticks`).
     */
    STICKS: (payload: SticksPayload) => {
      latestSticks = payload;
      if (!payload.blocked.left) vrcSticks.left = payload.left;
      if (!payload.blocked.right) {
        vrcSticks.right = payload.right;
        vrcJump = payload.jump ?? false;
      }
      stickTrace.push(payload);
      if (stickTrace.length > STICK_TRACE_MAX) stickTrace.splice(0, 5_000);
    },
    GETSTICKTRACE: (payload: { sinceMs?: number } | null) => {
      const since = payload?.sinceMs ?? 0;
      return stickTrace.filter((entry) => entry.t > since);
    },
    GETHMDTRACE: (payload: { sinceMs?: number } | null) => {
      const since = payload?.sinceMs ?? 0;
      return hmdTrace.filter((entry) => entry[0] > since);
    },
    GETVRCORIGIN: (_payload: void) => {
      return state.origin;
    },
    GETVRCORIGINSTATE: (_payload: void) => {
      return {
        hasOrigin: state.origin != null,
        source: state.originSource,
        worldPose: state.worldPose,
        transform: state.transform,
        matrix: state.origin,
      };
    },
    STARTORIGIN: (payload: { name?: string; texture?: string; showMarker?: boolean } | null) => {
      const showMarker = payload?.showMarker ?? Boolean(payload?.texture);
      const name = payload?.name ?? "originoverlay";
      const texture = payload?.texture ?? "./resources/PetPlay.png";
      main(name, texture, showMarker);
    },
    STOPORIGIN: (_payload: void) => {
      return stopOrigin();
    },
    GETOVERLAYLOCATION: (_payload: void) => {
      if (!state.overlayClass || !state.overlayHandle) {
        throw new Error("Overlay not initialized");
      }
      return getOverlayTransformAbsolute(state.overlayClass, state.overlayHandle);
    },
    INITOVROVERLAY: (payload: bigint) => {
      overlayPointer = String(payload);
      const systemPtr = Deno.UnsafePointer.create(payload);
      state.overlayClass = new OpenVR.IVROverlay(systemPtr);
    },
    ADDOVERLAY: (payload: string) => {
      if (!state.overlays.includes(payload)) {
        state.overlays.push(payload);
      }
      // Push the current origin immediately if we already have one.
      if (state.origin) {
        PostMan.PostMessage({
          target: payload as ActorId,
          type: "WORLDORIGIN",
          payload: state.origin,
        });
      }
    },
  } as const,
);

/**
 * Renew the avatar watch this often: the OSC actor's list is lost if it reloads after us, so a
 * one-off registration (ASSIGNVRC, restore) is not enough. WATCHAVATAR is idempotent.
 */
const WATCH_AVATAR_EVERY_MS = 5_000;
let watchedAvatarAt = -Infinity;

function watchAvatar(): void {
  if (!state.vrc) return;
  watchedAvatarAt = performance.now();
  try {
    PostMan.PostMessage({ target: state.vrc, type: "WATCHAVATAR", payload: state.id });
  } catch { /* the OSC actor is not up yet; ASSIGNVRC sends it again */ }
}

/** Forget the solved origin and its prediction; the next decoded OSC sample solves it again. */
function resetOriginEstimate(): void {
  estimateGeneration++;
  withdrawOriginAt = performance.now() + ORIGIN_WITHDRAW_MS;
  state.origin = null;
  state.transform = null;
  state.worldPose = null;
  state.originSource = null;
  state.rawTransform = null;
  state.lockMode = null;
  solver.reset();
  roomLock.reset();
  predictor.reset();
  newestSampleAt = 0;
}

function stopOrigin(): true {
  loopGeneration++;
  state.running = false;
  if (state.overlayClass && state.overlayHandle) {
    try {
      state.overlayClass.DestroyOverlay(state.overlayHandle);
    } catch {
      // Ignore OpenVR shutdown races.
    }
  }
  state.overlayHandle = 0n as OpenVR.OverlayHandle;
  state.origin = null;
  state.transform = null;
  state.worldPose = null;
  state.originSource = null;
  state.rawTransform = null;
  state.lockMode = null;
  solver.reset();
  roomLock.reset();
  predictor.reset();
  newestSampleAt = 0;
  return true;
}

/** No origin was solved in time: the overlays go back to room space. */
function withdrawOriginWhenDue(): void {
  if (withdrawOriginAt == null || performance.now() < withdrawOriginAt) return;
  withdrawOriginAt = null;
  if (state.overlays.length > 0) {
    PostMan.PostMessage({ target: state.overlays, type: "WORLDORIGIN", payload: null });
  }
}

function originReaction(): void {
  withdrawOriginAt = null;
  if (state.overlays.length > 0 && state.origin) {
    PostMan.PostMessage({
      target: state.overlays,
      type: "WORLDORIGIN",
      payload: state.origin,
    });
  }
}

function createDebugMarkerOverlay(overlayName: string, overlayTexture: string): void {
  const overlay = state.overlayClass;
  if (!overlay) return;
  const overlayHandlePTR = P.BigUint64P<OpenVR.OverlayHandle>();
  const error = overlay.CreateOverlay(overlayName, overlayName, overlayHandlePTR);
  if (error !== OpenVR.OverlayError.VROverlayError_None) {
    throw new Error(`Failed to create overlay: ${OpenVR.OverlayError[error]}`);
  }
  const overlayHandle = new Deno.UnsafePointerView(overlayHandlePTR).getBigUint64();
  state.overlayHandle = overlayHandle;
  // Paths like `./resources/PetPlay.png` are relative to the repository (`tempFile` goes up one).
  const path = tempFile(overlayTexture, `${import.meta.dirname!}/..`);
  const e = overlay.SetOverlayFromFile(overlayHandle, path);
  if (e !== OpenVR.OverlayError.VROverlayError_None) {
    log.error("SetOverlayFromFile failed: {error}", { error: OpenVR.OverlayError[e] ?? e });
  }
  overlay.SetOverlayWidthInMeters(overlayHandle, 0.5);
  overlay.ShowOverlay(overlayHandle);
}

function markerMatrixFromOrigin(origin: Matrix34Tuple): OpenVR.HmdMatrix34 {
  // Lay the marker flat on the VRChat world-origin floor, facing up (-90 deg around X).
  const c = origin[0][0];
  const s = origin[0][2];
  return {
    m: [
      [c, -s, 0, origin[0][3]],
      [0, 0, 1, origin[1][3] + 0.02],
      [-s, -c, 0, origin[2][3]],
    ],
  };
}

async function main(overlayName: string, overlayTexture: string, showMarker: boolean) {
  const generation = ++loopGeneration;
  lastStart = { name: overlayName, texture: overlayTexture, showMarker };
  solver = new VrcOriginSolver();
  roomLock = new VrcOriginRoomLock();
  predictor = new VrcRootPredictor();
  newestSampleAt = 0;
  state.running = true;
  state.showMarker = showMarker;

  try {
    if (showMarker) {
      log.info("Creating origin marker overlay...");
      createDebugMarkerOverlay(overlayName, overlayTexture);
    }

    while (generation === loopGeneration) {
      withdrawOriginWhenDue();
      if (state.vrc === "" || state.hmd === "") {
        await wait(IDLE_POLL_MS);
        continue;
      }

      let updated = false;
      try {
        updated = await pollOriginOnce();
      } catch (error) {
        log.error("pollOriginOnce failed: {error}", {
          error: error instanceof Error ? error.message : String(error),
        });
        await wait(IDLE_POLL_MS);
        continue;
      }

      await wait(updated || state.origin != null ? ACTIVE_POLL_MS : IDLE_POLL_MS);
    }
  } catch (e) {
    log.error("Error in origin: {error}", { error: e });
  } finally {
    if (generation === loopGeneration) {
      state.running = false;
    }
  }
}

async function pollOriginOnce(): Promise<boolean> {
  if (performance.now() - watchedAvatarAt > WATCH_AVATAR_EVERY_MS) watchAvatar();
  const estimate = estimateGeneration;
  const samples = await withTimeout(PostMan.PostMessage({
    target: state.vrc,
    type: "GETORIGINSAMPLES",
    payload: { sinceMs: newestSampleAt },
  }, true)) as VrcOriginSample[] | null;
  if (estimate !== estimateGeneration) return false;
  for (const sample of samples ?? []) {
    predictor.add(sample);
    newestSampleAt = Math.max(newestSampleAt, sample.t);
  }
  if (!predictor.hasSamples()) {
    // VRChat only sends what changes: after a reload, standing still, seed from the latest values.
    const coordinate = await withTimeout(PostMan.PostMessage({
      target: state.vrc,
      type: "GETCOORDINATE",
      payload: null,
    }, true)) as Record<string, number> | null;
    if (estimate !== estimateGeneration) return false;
    const seed = coordinate ? decodeVrcOriginPose(coordinate) : null;
    if (!seed) return false;
    predictor.add({ t: performance.timeOrigin + performance.now() - 1000, pose: seed });
  }
  const hmdPose = await withTimeout(PostMan.PostMessage({
    target: state.hmd,
    type: "GETHMDPOSITION",
    payload: null,
  }, true)) as OpenVR.TrackedDevicePose;

  if (estimate !== estimateGeneration || !hmdPose?.bPoseIsValid) return false;
  const hmdMatrix = hmdPose.mDeviceToAbsoluteTracking.m as Matrix34Tuple;
  // OpenVR's angular velocity is in tracking space: +Y is counter-clockwise, as yaw RH.
  const hmdYawRate = hmdPose.vAngularVelocity?.v?.[1] ?? 0;
  const v = hmdPose.vVelocity?.v ?? [0, 0, 0];
  lastHeadYawRate = hmdYawRate;

  const now = performance.timeOrigin + performance.now();
  syncWorldLocomotion(now);
  // VRChat defaults: left stick moves, right stick turns.
  const sticks = latestSticks && now - latestSticks.t < STICKS_STALE_MS ? latestSticks : null;
  const hmdYaw = Math.atan2(hmdMatrix[0][2], hmdMatrix[2][2]);
  const headWorldYaw = state.transform != null
    ? normalizeAngleRad(state.transform.yawRad - hmdYaw)
    : undefined;
  predictor.setInput(
    sticks
      ? {
        t: now,
        move: vrcSticks.left,
        turn: vrcSticks.right[0],
        headYawRate: hmdYawRate,
        jump: vrcJump,
        headWorldYaw,
        standing: realEyeHeight != null
          ? hmdMatrix[1][3] / realEyeHeight > STANDING_MIN_UPRIGHT
          : undefined,
      }
      : null,
  );
  const prediction = predictor.display(now);
  const worldPose = prediction.pose;
  if (
    (sticks != null && vrcJump) || Math.abs(prediction.velocity[1]) > AIRBORNE_VERTICAL_SPEED
  ) {
    airborneUntil = now + AIRBORNE_HOLD_MS;
  }
  const airborne = now < airborneUntil;
  // VRChat is moving the player: a stick, or a jump in progress.
  const stickMoving = sticks != null && (
    Math.hypot(vrcSticks.left[0], vrcSticks.left[1]) > 0.125 ||
    Math.abs(vrcSticks.right[0]) > 0.35 ||
    airborne
  );

  const stickTurning = predictor.isStickTurning();
  const solverPose: VrcOriginWorldPose = {
    ...worldPose,
    // During stick turns, use the simulator's predicted yaw so smooth turns track immediately
    // across OSC gaps; otherwise use raw OSC yaw for exact head-lead cancellation.
    yawRad: stickTurning ? worldPose.yawRad : (predictor.latestRawYawRad() ?? worldPose.yawRad),
  };
  updateWorldScale();
  solver.setScale(state.worldScale?.scale ?? 1);
  const raw = solver.update(
    solverPose,
    hmdMatrix,
    stickTurning,
    performance.now(),
    hmdYawRate,
    sticks != null,
  );
  hmdTrace.push([
    now,
    hmdMatrix[0][3],
    hmdMatrix[1][3],
    hmdMatrix[2][3],
    Math.atan2(hmdMatrix[0][2], hmdMatrix[2][2]),
    Math.hypot(v[0], v[1], v[2]),
  ]);
  if (hmdTrace.length > HMD_TRACE_MAX) hmdTrace.splice(0, 10_000);
  // Locomotion: the root's velocity in the room (via the raw yaw) against the HMD's, horizontally.
  // Physical motion moves both; VRChat locomotion only moves the root.
  // The root moves in VRChat metres; the room is `scale` times larger.
  const rootRoomVelocity = rotateYawRH(
    unityWorldPositionToRightHanded(prediction.velocity),
    raw.transform.yawRad,
  ).map((component) => component * raw.transform.scale) as Vec3;
  const locomotionSpeed = Math.hypot(rootRoomVelocity[0] - v[0], rootRoomVelocity[2] - v[2]);
  const solved = roomLock.update(
    raw.transform,
    worldPose,
    [hmdMatrix[0][3], hmdMatrix[1][3], hmdMatrix[2][3]],
    Math.hypot(v[0], v[1], v[2]),
    performance.now(),
    locomotionSpeed,
    stickMoving,
    sticks != null,
  );
  if (state.lockMode === "locked" && solved.mode === "moving") state.lockBreakCount++;
  const modeChanged = state.lockMode !== solved.mode;
  state.worldPose = worldPose;
  state.originSource = worldPose.source;
  state.rawTransform = raw.transform;
  state.transform = solved.transform;
  state.lockMode = solved.mode;
  state.lockErrorMeters = solved.errorMeters;

  let motion: WorldOriginMotion | null = null;
  if (solved.mode === "moving") {
    const [x, y, z] = worldPose.position;
    const [vx, vy, vz] = prediction.velocity;
    motion = {
      t: now,
      yawRad: solved.transform.yawRad,
      // Playspace yaw = hmdYaw + avatarYaw, so its rate is hmdYawRate + avatarYawRate (zero
      // whenever the turn stick is idle, avoiding a head-turn sawtooth between polls).
      yawRate: predictor.isStickTurning() ? prediction.yawRate + hmdYawRate : 0,
      scale: solved.transform.scale,
      // Where this transform puts the root (the floor under the HMD, or partway there while the
      // lock blends out).
      pivot: unityWorldPointToStanding(solved.transform, worldPose.position),
      rootRH: [x, y, -z],
      rootVelocityRH: [vx, vy, -vz],
    };
  }
  const nextOrigin: OpenVR.HmdMatrix34 & { motion: WorldOriginMotion | null; from: string } = {
    m: solved.matrix,
    motion,
    from: state.id,
  };
  if (state.showMarker && state.overlayHandle) {
    setTransform(markerMatrixFromOrigin(solved.matrix));
  }

  // A mode change always goes out: webxr must drop (or pick up) the motion model.
  if (solved.changed || modeChanged) {
    state.origin = nextOrigin;
    state.originChangeCount++;
    originReaction();
  }
  return true;
}

/**
 * A reply that never comes (its actor reloaded mid-request) would stall the poll loop for good;
 * this turns it into an error the loop logs and retries.
 */
function withTimeout<T>(promise: Promise<T>, ms = 1000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no reply in ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function setTransform(transform: OpenVR.HmdMatrix34): void {
  if (!state.overlayClass || !state.overlayHandle) return;
  setOverlayTransformAbsolute(state.overlayClass, state.overlayHandle, transform);
}
