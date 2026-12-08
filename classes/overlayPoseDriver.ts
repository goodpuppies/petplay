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
};

export type OverlayPoseInput = {
  hmd: OpenVR.HmdMatrix34;
  deviceIndex?: number;
  smoothing?: number;
  deviceToPose?: number[];
  rawUniverse?: boolean;
};

type CarryEntry = {
  handle: bigint;
  device?: number;
  relative?: OpenVR.HmdMatrix34;
  frozenAt?: number;
  smoothing?: number;
  deviceToPose?: THREE.Matrix4;
  local?: THREE.Matrix4;
  targetLocal?: THREE.Matrix4;
  localSmoother?: CarrySmoother;
  smoother?: CarrySmoother;
  shown?: THREE.Matrix4;
  /** Last known resting world pose in PetPlay frame (from absolute sync or release freeze). */
  lastAbsolutePetplay?: THREE.Matrix4;
  /** Raw-universe absolute pose saved before playspaceFrame anchor arrived. */
  lastAbsoluteRaw?: THREE.Matrix4;
};

const CARRY_FREEZE_MAX_MS = 1000;
/** Smooth (~45 ms) local offset tracking (push/pull, straighten) to absorb 1-frame IPC beats. */
const LOCAL_OFFSET_SMOOTHING = 0.48;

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
      const mat = matrix4FromRows(pose.hmd);
      if (pose.rawUniverse) {
        if (playspaceFrame.active) {
          entry.lastAbsolutePetplay = mat.premultiply(
            new THREE.Matrix4().fromArray(playspaceFrame.rawToPetplay),
          );
          entry.lastAbsoluteRaw = undefined;
        } else {
          entry.lastAbsoluteRaw = mat;
          entry.lastAbsolutePetplay = undefined;
        }
      } else {
        entry.lastAbsolutePetplay = mat;
        entry.lastAbsoluteRaw = undefined;
      }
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
  freezeCarried(deviceIndex: number): number[] | null {
    const overlay = this.overlay;
    if (!overlay || this.systemPointer == null) return null;
    this.releasePacer ??= tryCreateOpenVrOverlayFramePacer(
      Deno.UnsafePointer.value(this.systemPointer),
      null,
      true,
      false,
      "fast",
      `${this.label}-release`,
    );
    let pose: THREE.Matrix4 | null | undefined;
    const devicePose = () => {
      if (pose !== undefined) return pose;
      this.releasePacer?.paceToDisplayAndRefreshPoses();
      const matrix = this.releasePacer?.getCachedTrackedDevicePose(deviceIndex)?.matrix;
      pose = matrix ? new THREE.Matrix4().fromArray(Array.from(matrix, Number)) : null;
      return pose;
    };

    let pointer: number[] | null = null;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.device !== deviceIndex || !entry.relative || !entry.handle) continue;
      const device = entry.smoothing != null && entry.shown ? null : devicePose();
      const pinned = entry.smoothing != null && entry.shown
        ? entry.shown.clone()
        : device?.clone().multiply(matrix4FromRows(entry.relative));
      if (pinned) {
        this.setOverlayAbsolute(overlay, entry.handle, pinned);
        entry.lastAbsolutePetplay = pinned.clone();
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
  ): number[] | null {
    if (!payload || typeof payload.deviceIndex !== "number") return null;
    if (payload.anchor !== undefined) this.setPlayspaceAnchor(payload.anchor);
    const pointer = this.freezeCarried(payload.deviceIndex);
    if (pointer && payload.seq != null && payload.replyTo && reply) {
      reply(payload.replyTo, payload.seq, pointer);
    }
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
      if (entry.frozenAt != null) {
        entry.frozenAt = undefined;
        cleared++;
      }
      if (entry.lastAbsoluteRaw && playspaceFrame.active) {
        entry.lastAbsolutePetplay = entry.lastAbsoluteRaw.clone().premultiply(
          new THREE.Matrix4().fromArray(playspaceFrame.rawToPetplay),
        );
        entry.lastAbsoluteRaw = undefined;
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
    entry.local = undefined;
    entry.targetLocal = undefined;
    entry.localSmoother = undefined;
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
      entry.deviceToPose = (entry.deviceToPose ?? new THREE.Matrix4()).fromArray(pose.deviceToPose);
      const previous = this.options?.onTrace ? entry.targetLocal?.clone() : undefined;
      entry.targetLocal = (entry.targetLocal ?? new THREE.Matrix4()).copy(entry.deviceToPose).invert()
        .multiply(matrix4FromRows(pose.hmd));
      if (entry.local == null) {
        entry.local = entry.targetLocal.clone();
      }
      entry.localSmoother ??= new CarrySmoother();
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
        if (entry.lastAbsolutePetplay && entry.local && Math.abs(entry.local.determinant()) > 1e-12) {
          const seedFrame = entry.lastAbsolutePetplay.clone().multiply(entry.local.clone().invert());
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
          for (const [key, entry] of this.entries.entries()) {
            if (entry.smoothing == null || !entry.handle) continue;
            if (entry.device == null || !entry.local || !entry.deviceToPose || !entry.smoother) {
              continue;
            }
            const pose = pacer.getUnpredictedPose(entry.device);
            if (!pose) continue;
            this.carryDevice.fromArray(Array.from(pose, Number));
            this.carryPointer.copy(this.carryDevice).multiply(entry.deviceToPose);
            const frame = entry.smoother.step(this.carryPointer.elements, entry.smoothing!, now);
            const smoothedLocal = entry.targetLocal && entry.localSmoother
              ? entry.localSmoother.step(entry.targetLocal.elements, LOCAL_OFFSET_SMOOTHING, now)
              : entry.local;
            entry.local.copy(smoothedLocal);
            this.carryWorld.copy(frame).multiply(entry.local);
            entry.shown = (entry.shown ?? new THREE.Matrix4()).copy(this.carryWorld);
            if (this.options?.onTrace) {
              const phase = pacer.sampleVsyncPhase();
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
            this.setOverlayAbsolute(overlay, entry.handle, this.carryWorld);
          }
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
