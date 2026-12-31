/**
 * Shared OpenVR overlay pose & carry driver for every process-owned display overlay host
 * (`displayOverlayHost`, `localWindowOverlay`, `remoteMediaOverlay`).
 *
 * Centralizes:
 * - Smoothed grab carries (`CarrySmoother`) stepped once per display vsync on unpredicted poses.
 * - `FOLLOWRELEASE` freeze-at-shown-pose (and pinned pointer handback) with a 1 s stale-sync guard.
 * - `playspaceFrame` universe conversion (`TrackingUniverseRawAndUncalibrated` vs `Standing`).
 *
 * Until all display textures are presented directly by `overlayRenderOwner` via shared handles,
 * every display host delegates pose placement here so monitor, window, and remote displays move
 * identically.
 */
import * as THREE from "three";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { CarrySmoother } from "./environment/grabSmoothing.ts";
import {
  type CarryPush,
  carryPushTiming,
  epochNowMs,
  nextVsyncEpochMs,
  pushedLocal,
  PushTrack,
} from "./environment/carryPush.ts";
import { tryCreateOpenVrOverlayFramePacer } from "./openVrOverlayFramePacing.ts";
import { setOverlayTransform } from "./openvrTransform.ts";
import { playspaceFrame } from "./playspaceFrame.ts";
import { wait } from "./utils.ts";
import { acquireWindowsHighResTimer } from "./windowsTimer.ts";

export type FollowReleasePayload = {
  deviceIndex: number;
  seq?: number;
  replyTo?: string;
  anchor?: number[] | null;
  /** The carry's final push sample: the release finishes replaying the push up to it. */
  push?: CarryPush;
};

export type OverlayPoseInput = {
  hmd: OpenVR.HmdMatrix34;
  deviceIndex?: number;
  smoothing?: number;
  relativeCarry?: boolean;
  deviceToPose?: number[];
  rawUniverse?: boolean;
  /** The carry's push timeline sample this pose was captured at (`carryPush.ts`). */
  push?: CarryPush;
};

type CarryEntry = {
  handle: bigint;
  device?: number;
  relative?: OpenVR.HmdMatrix34;
  frozenAt?: number;
  smoothing?: number;
  relativeCarry?: boolean;
  deviceToPose?: THREE.Matrix4;
  local?: THREE.Matrix4;
  targetLocal?: THREE.Matrix4;
  /** The push offset `targetLocal` was captured at, and the carry's push timeline. */
  targetPushOffset?: readonly [number, number, number];
  pushTrack?: PushTrack;
  /** The push timeline moment (epoch ms) last shown. */
  shownPushAt?: number;
  /**
   * Let go while the push still replays: the controller frame is held, the push plays on to its
   * final sample (`until`), and only then is the screen pinned and the release answered.
   */
  releasing?: { frame: THREE.Matrix4; until: number; done?: (pointer: number[]) => void };
  smoother?: CarrySmoother;
  shown?: THREE.Matrix4;
  /**
   * Last known resting world pose (from an absolute sync or a release pin), kept in the universe
   * the overlay was placed in: raw tracking (`raw`) or, without a playspace anchor, Standing. A
   * grab seeds its smoother from it converted with the anchor current at that moment, the same one
   * its controller poses are converted with; converting on arrival instead baked in whatever anchor
   * this host had then, and a playspace move between the two made the first grab glide in from
   * the old frame.
   */
  rest?: { pose: THREE.Matrix4; raw: boolean };
};

const CARRY_FREEZE_MAX_MS = 1000;

/** A PetPlay-frame pose as a {@link CarryEntry.rest}, in the universe overlays are placed in. */
function restFromPetplay(pose: THREE.Matrix4): { pose: THREE.Matrix4; raw: boolean } {
  return playspaceFrame.active
    ? {
      pose: pose.clone().premultiply(new THREE.Matrix4().fromArray(playspaceFrame.petplayToRaw)),
      raw: true,
    }
    : { pose: pose.clone(), raw: false };
}

/**
 * A rest pose in the current PetPlay frame, or none when a raw pose has no anchor to convert with
 * (Standing and raw differ by an unknown calibration; better no seed than a wrong one).
 */
function restPetplay(rest: CarryEntry["rest"]): THREE.Matrix4 | undefined {
  if (!rest) return undefined;
  if (!rest.raw) return rest.pose.clone();
  if (!playspaceFrame.active) return undefined;
  return rest.pose.clone().premultiply(new THREE.Matrix4().fromArray(playspaceFrame.rawToPetplay));
}

export function syncUniverse(rawUniverse?: boolean): OpenVR.TrackingUniverseOrigin {
  return rawUniverse
    ? OpenVR.TrackingUniverseOrigin.TrackingUniverseRawAndUncalibrated
    : OpenVR.TrackingUniverseOrigin.TrackingUniverseStanding;
}

function matrix4FromRows(hmd: OpenVR.HmdMatrix34): THREE.Matrix4 {
  const m = hmd.m;
  return new THREE.Matrix4().set(
    m[0][0], m[0][1], m[0][2], m[0][3],
    m[1][0], m[1][1], m[1][2], m[1][3],
    m[2][0], m[2][1], m[2][2], m[2][3],
    0, 0, 0, 1,
  );
}

/** A pose's rotation, for a trace row. */
function turnRow(pose: THREE.Matrix4): { qx: number; qy: number; qz: number; qw: number } {
  const q = new THREE.Quaternion().setFromRotationMatrix(pose);
  return {
    qx: +q.x.toFixed(5),
    qy: +q.y.toFixed(5),
    qz: +q.z.toFixed(5),
    qw: +q.w.toFixed(5),
  };
}

export class OverlayPoseDriver {
  private overlay: OpenVR.IVROverlay | null = null;
  private overlayPointer: Deno.PointerValue = null;
  private systemPointer: Deno.PointerValue = null;
  private readonly entries = new Map<string, CarryEntry>();
  private carryPacer: ReturnType<typeof tryCreateOpenVrOverlayFramePacer> = null;
  private releasePacer: ReturnType<typeof tryCreateOpenVrOverlayFramePacer> = null;
  private carryLoopRunning = false;
  private disposed = false;

  private readonly carryPointer = new THREE.Matrix4();
  private readonly carryWorld = new THREE.Matrix4();
  private readonly carryDevice = new THREE.Matrix4();
  private readonly carryRefDevice = new THREE.Matrix4();
  private readonly carryRelative = new THREE.Matrix4();
  private readonly pushOffset = new THREE.Vector3();
  private readonly easeRows = new Float32Array(12);

  constructor(
    private readonly label: string,
    private readonly options?: {
      onTrace?: (entry: Record<string, number | string>) => void;
    },
  ) {}

  setRuntime(
    overlay: OpenVR.IVROverlay | null,
    systemPointer: Deno.PointerValue | null = null,
    overlayPointer: Deno.PointerValue | null = null,
  ): void {
    this.overlay = overlay;
    this.overlayPointer = overlayPointer;
    this.systemPointer = systemPointer;
    if (!overlay || !systemPointer) {
      this.carryPacer = null;
      this.releasePacer = null;
    }
    this.disposed = false;
  }

  setPlayspaceAnchor(anchor: number[] | null): { active: boolean } {
    playspaceFrame.setAnchor(anchor);
    return { active: playspaceFrame.active };
  }

  remove(key: string): void {
    this.entries.delete(key);
  }

  dispose(): void {
    this.disposed = true;
    this.entries.clear();
    this.overlay = null;
    this.overlayPointer = null;
    this.systemPointer = null;
    this.carryPacer = null;
    this.releasePacer = null;
  }

  /**
   * Apply a display pose sync for `key` (`handle`). Returns `false` if a stale in-flight
   * controller-relative sync was ignored after `freezeCarried`.
   */
  sync(
    key: string,
    handle: bigint,
    pose: OverlayPoseInput,
    applyDirect?: () => void,
  ): boolean {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { handle };
      this.entries.set(key, entry);
    } else {
      entry.handle = handle;
    }

    if (!this.acceptTransform(entry, pose, key)) return false;

    if (entry.smoothing != null && this.overlay && this.systemPointer != null) {
      this.ensureSmoothedCarryLoop();
      return true;
    }

    if (pose.deviceIndex == null) {
      entry.rest = { pose: matrix4FromRows(pose.hmd), raw: !!pose.rawUniverse };
    }

    if (this.options?.onTrace && pose.deviceIndex == null) {
      const m = pose.hmd.m;
      this.options.onTrace({
        k: "abs",
        id: key,
        t: +performance.now().toFixed(2),
        x: +m[0][3].toFixed(4),
        y: +m[1][3].toFixed(4),
        z: +m[2][3].toFixed(4),
        fx: +(-m[0][2]).toFixed(4),
        fy: +(-m[1][2]).toFixed(4),
        fz: +(-m[2][2]).toFixed(4),
      });
    }

    if (applyDirect) {
      applyDirect();
    } else if (this.overlay && handle) {
      setOverlayTransform(
        this.overlay,
        handle,
        pose.hmd,
        pose.deviceIndex,
        syncUniverse(pose.rawUniverse),
      );
    }
    return true;
  }

  /**
   * Freeze all overlays carried by `deviceIndex` at their current rendered pose (last smoothed
   * pose for smoothed carries, or fresh predicted controller pose × relative for rigid carries).
   * Returns the pinned pointer frame (column-major 4×4) for the first smoothed carry so the scene
   * worker can land the window at the exact same spot.
   */
  freezeCarried(
    deviceIndex: number,
    /** The device's current pose, for a test without OpenVR; defaults to a fresh OpenVR pose. */
    currentDevicePose?: () => ArrayLike<number> | null,
    /** The carry's final push sample, if it pushed (see {@link FollowReleasePayload.push}). */
    finalPush?: CarryPush,
    /** Gets the landing pointer of a release that first finishes replaying its push. */
    onDeferredPointer?: (pointer: number[]) => void,
  ): number[] | null {
    const overlay = this.overlay;
    if (!currentDevicePose && (!overlay || this.systemPointer == null)) return null;
    let pose: THREE.Matrix4 | null | undefined;
    const devicePose = () => {
      if (pose !== undefined) return pose;
      let matrix: ArrayLike<number> | null | undefined;
      if (currentDevicePose) {
        matrix = currentDevicePose();
      } else {
        this.releasePacer ??= tryCreateOpenVrOverlayFramePacer(
          Deno.UnsafePointer.value(this.systemPointer),
          null,
          true,
          false,
          "fast",
          `${this.label}-release`,
        );
        this.releasePacer?.paceToDisplayAndRefreshPoses();
        matrix = this.releasePacer?.getCachedTrackedDevicePose(deviceIndex)?.matrix;
      }
      pose = matrix ? new THREE.Matrix4().fromArray(Array.from(matrix, Number)) : null;
      return pose;
    };

    let pointer: number[] | null = null;
    let deferred = false;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.device !== deviceIndex || !entry.relative || !entry.handle) continue;
      // Mid-push: hold the controller frame but play the push on to its end (`stepCarried`).
      if (
        entry.smoothing != null && entry.shown && entry.smoother && entry.pushTrack &&
        finalPush && finalPush.at > (entry.shownPushAt ?? -Infinity)
      ) {
        entry.pushTrack.add(finalPush);
        entry.releasing = {
          frame: entry.smoother.frame.clone(),
          until: finalPush.at,
          done: deferred ? undefined : onDeferredPointer,
        };
        deferred = true;
        entry.frozenAt = performance.now();
        continue;
      }
      const device = entry.smoothing != null && entry.shown ? null : devicePose();
      // The latest offset, which may be newer than the last step: a window still turning to face
      // its viewer would otherwise pause here.
      const latest = entry.targetLocal && (finalPush != null || entry.targetPushOffset == null)
        ? entry.targetLocal
        : undefined;
      const pinned = entry.smoothing != null && entry.shown
        ? latest && entry.smoother
          ? entry.smoother.frame.clone().multiply(latest)
          : entry.shown.clone()
        : device?.clone().multiply(matrix4FromRows(entry.relative));
      if (pinned) {
        if (overlay) this.setOverlayAbsolute(overlay, entry.handle, pinned);
        entry.rest = restFromPetplay(pinned);
        if (this.options?.onTrace) {
          const e = pinned.elements;
          this.options.onTrace({
            k: "rel",
            id: key,
            t: +performance.now().toFixed(2),
            sm: entry.smoothing ?? 0,
            x: +e[12]!.toFixed(4),
            y: +e[13]!.toFixed(4),
            z: +e[14]!.toFixed(4),
            ...turnRow(pinned),
          });
        }
        // Divide out `targetLocal` (matching webxr's `follow.latched`), not the lagging smoothed
        // `entry.local`, so `landOnLatch(pointer * follow.latched)` lands at `pinned` with 0 mm snap
        // even when releasing mid-push/pull.
        const releaseLocal = entry.targetLocal ?? entry.local;
        if (pointer == null && entry.smoothing != null && releaseLocal) {
          pointer = Array.from(pinned.multiply(releaseLocal.clone().invert()).elements);
        }
      }
      this.clearSmoothing(entry);
      entry.device = undefined;
      entry.relative = undefined;
      entry.frozenAt = performance.now();
    }
    return pointer;
  }

  /**
   * Standard `FOLLOWRELEASE` actor message handler: updates `playspaceFrame` if `anchor` was
   * attached, freezes all carried overlays on `deviceIndex`, and posts `FOLLOWRELEASED` back to
   * `replyTo` when a smoothed carry has a pinned landing pointer.
   */
  handleFollowRelease(
    payload: FollowReleasePayload | null | undefined,
    reply?: (target: string, seq: number, pose: number[]) => void,
    currentDevicePose?: () => ArrayLike<number> | null,
  ): number[] | null {
    if (!payload || typeof payload.deviceIndex !== "number") return null;
    if (payload.anchor !== undefined) this.setPlayspaceAnchor(payload.anchor);
    const answer = (pointer: number[]) => {
      if (payload.seq != null && payload.replyTo && reply) {
        reply(payload.replyTo, payload.seq, pointer);
      }
    };
    const pointer = this.freezeCarried(
      payload.deviceIndex,
      currentDevicePose,
      payload.push,
      answer,
    );
    if (pointer) answer(pointer);
    return pointer;
  }

  /**
   * Clears any in-flight release freeze so a fast regrab immediately resumes tracking instead of
   * stalling at the previous release pose for `CARRY_FREEZE_MAX_MS` (1 s) and snapping.
   */
  handleFollowStart(anchor?: number[] | null): void {
    if (anchor !== undefined) this.setPlayspaceAnchor(anchor);
    let cleared = 0;
    for (const entry of this.entries.values()) {
      // A regrab owns the screen now: stop replaying the last release's push.
      entry.releasing = undefined;
      if (entry.frozenAt != null) {
        entry.frozenAt = undefined;
        cleared++;
      }
    }
    this.options?.onTrace?.({
      k: "start",
      t: +performance.now().toFixed(2),
      cleared,
    });
  }

  private clearSmoothing(entry: CarryEntry): void {
    entry.smoothing = undefined;
    entry.relativeCarry = undefined;
    entry.local = undefined;
    entry.targetLocal = undefined;
    entry.targetPushOffset = undefined;
    entry.pushTrack = undefined;
    entry.shownPushAt = undefined;
    entry.releasing = undefined;
    entry.smoother = undefined;
    entry.shown = undefined;
  }

  private acceptTransform(entry: CarryEntry, pose: OverlayPoseInput, key?: string): boolean {
    if (entry.frozenAt != null) {
      const expired = performance.now() - entry.frozenAt > CARRY_FREEZE_MAX_MS;
      if (pose.deviceIndex != null && !expired) {
        this.options?.onTrace?.({
          k: "rej",
          id: key ?? "",
          t: +performance.now().toFixed(2),
          ageMs: +(performance.now() - entry.frozenAt).toFixed(1),
        });
        return false;
      }
      entry.frozenAt = undefined;
    }
    entry.device = pose.deviceIndex;
    entry.relative = pose.deviceIndex == null ? undefined : pose.hmd;
    if (pose.deviceIndex != null && pose.smoothing && pose.deviceToPose?.length === 16) {
      entry.smoothing = pose.smoothing;
      entry.relativeCarry = pose.relativeCarry || undefined;
      entry.deviceToPose = (entry.deviceToPose ?? new THREE.Matrix4()).fromArray(pose.deviceToPose);
      const previous = this.options?.onTrace ? entry.targetLocal?.clone() : undefined;
      entry.targetLocal = (entry.targetLocal ?? new THREE.Matrix4()).copy(entry.deviceToPose).invert()
        .multiply(matrix4FromRows(pose.hmd));
      if (entry.local == null) {
        entry.local = entry.targetLocal.clone();
      }
      entry.pushTrack ??= new PushTrack();
      entry.pushTrack.add(pose.push);
      entry.targetPushOffset = pose.push?.offset;
      if (previous && this.options?.onTrace) {
        const a = new THREE.Vector3(), b = new THREE.Vector3();
        const qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), sc = new THREE.Vector3();
        previous.decompose(a, qa, sc);
        entry.targetLocal.decompose(b, qb, sc);
        this.options.onTrace({
          k: "s",
          t: +performance.now().toFixed(2),
          dm: +a.distanceTo(b).toFixed(5),
          dDeg: +(qa.angleTo(qb) * 180 / Math.PI).toFixed(3),
        });
      }
      if (!entry.smoother) {
        entry.smoother = new CarrySmoother();
        // Seed from the display's exact resting pose so frame 0 of a grab (or fast regrab)
        // glides from where the display was sitting instead of snapping to the hand's current pose.
        const rest = restPetplay(entry.rest);
        if (rest && entry.local && Math.abs(entry.local.determinant()) > 1e-12) {
          const seedFrame = rest.multiply(entry.local.clone().invert());
          entry.smoother.seed(seedFrame.elements, performance.now() - 13.33);
        }
      }
    } else {
      this.clearSmoothing(entry);
    }
    return true;
  }

  private setOverlayAbsolute(
    overlay: OpenVR.IVROverlay,
    handle: bigint,
    pose: THREE.Matrix4,
  ): void {
    playspaceFrame.poseColumnMajorToRows34(pose.elements, this.easeRows);
    const r = this.easeRows;
    setOverlayTransform(
      overlay,
      handle,
      { m: [[r[0], r[1], r[2], r[3]], [r[4], r[5], r[6], r[7]], [r[8], r[9], r[10], r[11]]] } as
        OpenVR.HmdMatrix34,
      undefined,
      playspaceFrame.universe,
    );
  }

  private setOverlayRelative(
    overlay: OpenVR.IVROverlay,
    handle: bigint,
    deviceIndex: number,
    refDevicePose: ArrayLike<number>,
    worldPose: THREE.Matrix4,
  ): void {
    this.carryRefDevice.fromArray(Array.from(refDevicePose, Number));
    if (!(Math.abs(this.carryRefDevice.determinant()) > 1e-9)) {
      this.setOverlayAbsolute(overlay, handle, worldPose);
      return;
    }
    this.carryRelative.copy(this.carryRefDevice).invert().multiply(worldPose);
    const e = this.carryRelative.elements;
    setOverlayTransform(
      overlay,
      handle,
      {
        m: [
          [e[0], e[4], e[8], e[12]],
          [e[1], e[5], e[9], e[13]],
          [e[2], e[6], e[10], e[14]],
        ],
      } as OpenVR.HmdMatrix34,
      deviceIndex,
    );
  }

  /**
   * One display-rate step of every smoothed carry: smooths the controller's pointer frame and the
   * carry's local offset, and places the overlay there. The vsync loop calls it with OpenVR's
   * unpredicted poses; a test can call it with its own clock and controller poses.
   */
  stepCarried(
    now: number,
    devicePose: (deviceIndex: number) => ArrayLike<number> | null | undefined,
    phase?: { frameIndex: bigint | number; msSinceVsync: number } | null,
    /** The vsync (epoch ms) this step is presented at; the push timeline is replayed for it. */
    presentAtMs = epochNowMs(),
    /** Predicted pose for `relativeCarry` attachment (`device⁻¹ × smoothed`). */
    predictedDevicePose?: (deviceIndex: number) => ArrayLike<number> | null | undefined,
  ): void {
    const pushAt = presentAtMs - carryPushTiming.delayMs;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.smoothing == null || !entry.handle) continue;
      if (entry.releasing) {
        this.stepReleasing(key, entry, pushAt);
        continue;
      }
      if (entry.device == null || !entry.local || !entry.deviceToPose || !entry.smoother) {
        continue;
      }
      const pose = devicePose(entry.device);
      if (!pose) continue;
      this.carryDevice.fromArray(Array.from(pose, Number));
      this.carryPointer.copy(this.carryDevice).multiply(entry.deviceToPose);
      const frame = entry.smoother.step(this.carryPointer.elements, entry.smoothing!, now);
      if (entry.targetLocal && entry.targetPushOffset && entry.pushTrack) {
        pushedLocal(
          entry.targetLocal.elements,
          entry.targetPushOffset,
          entry.pushTrack.offsetAt(pushAt, this.pushOffset, carryPushTiming.extrapolateMs),
          entry.local,
        );
        entry.shownPushAt = pushAt;
      } else if (entry.targetLocal) {
        entry.local.copy(entry.targetLocal);
      }
      this.carryWorld.copy(frame).multiply(entry.local);
      entry.shown = (entry.shown ?? new THREE.Matrix4()).copy(this.carryWorld);
      if (this.options?.onTrace) {
        const e = this.carryWorld.elements;
        this.options.onTrace({
          k: "f",
          id: key,
          t: +now.toFixed(2),
          v: phase ? Number(phase.frameIndex) : -1,
          ms: phase ? +phase.msSinceVsync.toFixed(2) : -1,
          x: +this.carryPointer.elements[12].toFixed(4),
          y: +this.carryPointer.elements[13].toFixed(4),
          z: +this.carryPointer.elements[14].toFixed(4),
          wx: +e[12].toFixed(4),
          wy: +e[13].toFixed(4),
          wz: +e[14].toFixed(4),
        });
      }
      if (this.overlay) {
        if (entry.relativeCarry && entry.device != null) {
          const refPose = predictedDevicePose?.(entry.device) ?? pose;
          this.setOverlayRelative(this.overlay, entry.handle, entry.device, refPose, this.carryWorld);
        } else {
          this.setOverlayAbsolute(this.overlay, entry.handle, this.carryWorld);
        }
      }
    }
  }

  /** A release finishing its push: the held frame times the replayed push, then pin and answer. */
  private stepReleasing(key: string, entry: CarryEntry, pushAt: number): void {
    const releasing = entry.releasing!;
    if (!entry.targetLocal || !entry.targetPushOffset || !entry.pushTrack || !entry.local) {
      entry.releasing = undefined;
      return;
    }
    const done = pushAt >= releasing.until;
    pushedLocal(
      entry.targetLocal.elements,
      entry.targetPushOffset,
      entry.pushTrack.offsetAt(Math.min(pushAt, releasing.until), this.pushOffset),
      entry.local,
    );
    this.carryWorld.copy(releasing.frame).multiply(entry.local);
    entry.shown = (entry.shown ?? new THREE.Matrix4()).copy(this.carryWorld);
    if (this.overlay) this.setOverlayAbsolute(this.overlay, entry.handle, this.carryWorld);
    if (!done) return;
    const pinned = this.carryWorld.clone();
    entry.rest = restFromPetplay(pinned);
    if (this.options?.onTrace) {
      const e = pinned.elements;
      this.options.onTrace({
        k: "rel",
        id: key,
        t: +performance.now().toFixed(2),
        sm: entry.smoothing ?? 0,
        x: +e[12]!.toFixed(4),
        y: +e[13]!.toFixed(4),
        z: +e[14]!.toFixed(4),
        ...turnRow(pinned),
      });
    }
    // Lands at `pointer * latched`, with `latched` the final local offset: exactly `pinned`.
    const pointer = Array.from(pinned.multiply(entry.local.clone().invert()).elements);
    const answer = releasing.done;
    entry.releasing = undefined;
    this.clearSmoothing(entry);
    entry.device = undefined;
    entry.relative = undefined;
    entry.frozenAt = performance.now();
    answer?.(pointer);
  }

  /** Where a smoothed carry was last placed (column-major 4×4, PetPlay frame), if carried. */
  shownPose(key: string): THREE.Matrix4 | undefined {
    return this.entries.get(key)?.shown;
  }

  private smoothedEntries(): CarryEntry[] {
    const out: CarryEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.smoothing != null && entry.handle) out.push(entry);
    }
    return out;
  }

  private ensureSmoothedCarryLoop(): void {
    if (this.carryLoopRunning || this.systemPointer == null || !this.overlay) return;
    this.carryPacer ??= tryCreateOpenVrOverlayFramePacer(
      Deno.UnsafePointer.value(this.systemPointer),
      null,
      true,
      false,
      "vsync",
      `${this.label}-carry`,
    );
    const pacer = this.carryPacer;
    if (!pacer) return;
    if (this.overlayPointer != null && !pacer.isOverlayFrameSyncEnabled()) {
      pacer.enableOverlayFrameSync(Deno.UnsafePointer.value(this.overlayPointer));
    }
    this.carryLoopRunning = true;
    const releaseHighResTimer = acquireWindowsHighResTimer();
    void (async () => {
      try {
        let lastVsync = -1n;
        while (!this.disposed && this.smoothedEntries().length > 0) {
          await pacer.paceToDisplayAndRefreshPosesYielding();
          const overlay = this.overlay;
          if (!overlay) break;
          const vsync = pacer.sampleVsyncPhase()?.frameIndex ?? -1n;
          if (vsync === lastVsync) {
            await wait(1);
            continue;
          }
          lastVsync = vsync;
          const now = performance.now();
          pacer.refreshUnpredictedPoses();
          const phase = pacer.sampleVsyncPhase();
          this.stepCarried(
            now,
            (index) => pacer.getUnpredictedPose(index),
            phase,
            nextVsyncEpochMs(phase, pacer.getDisplayPeriodMs()) ?? epochNowMs(),
            (index) => pacer.getCachedTrackedDevicePose(index)?.matrix,
          );
        }
      } catch (error) {
        console.error(`[${this.label}] smoothed carry loop:`, error);
      } finally {
        releaseHighResTimer();
        this.carryLoopRunning = false;
      }
    })();
  }
}
