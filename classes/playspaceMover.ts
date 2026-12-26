/**
 * Space move: hold the left stick click and drag the SteamVR playspace with your hand.
 *
 * Rewrites the live standing zero pose (`IVRChaperoneSetup`) the way WayVR's OpenVR mover does
 * (`wayvr/src/backend/openvr/playspace.rs`), so every game follows the hand. PetPlay itself works
 * in {@link playspaceFrame}, which this anchors at attach, so its own displays and menus travel
 * with the user instead of the world.
 *
 * The drag follows the hand's raw-tracking position since the click, not a per-frame delta of
 * standing poses, so it does not depend on when SteamVR applies each commit. The collision
 * bounds are counter-moved so the guardian stays on the real walls.
 */
import { join } from "@std/path";
import { LogChannel } from "@mommysgoodpuppy/logchannel";
import * as OpenVR from "../submodules/OpenVR_TS_Bindings_Deno/openvr_bindings.ts";
import { P } from "../submodules/OpenVR_TS_Bindings_Deno/pointers.ts";
import { configDir } from "./appPaths.ts";
import { pulseHand } from "./environment/haptics.ts";
import { invertRigid, multiply, playspaceFrame } from "./playspaceFrame.ts";

type PersistedSpaceMove = {
  dirty: boolean;
  pid: number;
  cleanZero: number[];
  committedZero: number[];
};

function spaceMoveOriginPath(): string {
  return join(configDir(), "space-move-origin.json");
}

function readPersistedSpaceMove(): PersistedSpaceMove | null {
  try {
    const raw = JSON.parse(Deno.readTextFileSync(spaceMoveOriginPath()));
    if (
      raw &&
      typeof raw === "object" &&
      typeof raw.dirty === "boolean" &&
      typeof raw.pid === "number" &&
      Array.isArray(raw.cleanZero) &&
      raw.cleanZero.length === 16 &&
      Array.isArray(raw.committedZero) &&
      raw.committedZero.length === 16
    ) {
      return raw as PersistedSpaceMove;
    }
  } catch {
    // missing or invalid
  }
  return null;
}

function writePersistedSpaceMove(data: PersistedSpaceMove): void {
  try {
    const dir = configDir();
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(spaceMoveOriginPath(), JSON.stringify(data));
  } catch {
    // ignore persistence errors
  }
}

/** Floats per `HmdQuad_t`: four `HmdVector3_t` corners. */
const QUAD_FLOATS = 12;
/** A hand cannot move this far (m²) between frames; WayVR's guard against tracking glitches. */
const MAX_STEP_SQ = 1000;

/** The mover of this worker's XR session, for UI in the same worker. */
let activeMover: PlayspaceMover | null = null;

/** Space move's reset, from the wrist menu. `false` when space move is unavailable. */
export function resetPlayspace(): boolean {
  if (!activeMover) return false;
  activeMover.reset();
  return true;
}

/**
 * Reset Space Move back to the clean room zero only if currently offset (e.g. on SteamVR
 * `VREvent_Quit` or PetPlay process exit). No-op when not space-moved.
 */
export function resetPlayspaceIfDirty(): boolean {
  if (!activeMover) return false;
  return activeMover.resetIfDirty();
}

/** True while SteamVR's playspace events are answers to our own Space Move. */
export function playspaceMovedRecently(): boolean {
  return activeMover?.movedRecently ?? false;
}

/**
 * Re-anchor {@link playspaceFrame} to SteamVR's current standing zero pose after a tracking
 * universe change (e.g. SteamLink reconnect). Ignored during or right after a SpaceDrag commit.
 */
export function reanchorPlayspaceFrame(): boolean {
  if (!activeMover) return false;
  return activeMover.reanchor();
}

/**
 * Read SteamVR's live collision bounds (`IVRChaperoneSetup::GetLiveCollisionBoundsInfo`)
 * transformed into PetPlay's anchored {@link playspaceFrame}, so importing the playspace
 * stays aligned with the physical room even after a space move.
 * Returns flat xyz quad corners (12 floats per `HmdQuad_t`) or `null` when unavailable.
 */
export function readSteamVrCollisionBounds(): Float32Array | null {
  if (!activeMover) return null;
  return activeMover.readLiveBoundsInPetplayFrame();
}

type Drag = {
  /** Live standing zero pose at the click (column-major). */
  start: Float32Array;
  /** Hand position in raw tracking at the click. */
  hand: [number, number, number];
  last: [number, number, number];
  /** Live collision bounds at the click (standing coordinates of `start`). */
  bounds: Float32Array | null;
};

export class PlayspaceMover {
  private readonly setup: OpenVR.IVRChaperoneSetup;
  /** Row-major 3×4 scratch, the `HmdMatrix34_t` layout. */
  private readonly rows = new Float32Array(12);
  private readonly rowsPtr = Deno.UnsafePointer.of(this.rows) as Deno.PointerValue<
    OpenVR.HmdMatrix34
  >;
  private readonly zero = new Float32Array(16);
  private readonly boundsXform = new Float32Array(16);
  private readonly inverse = new Float32Array(16);
  private drag: Drag | null = null;
  private lastCommittedAt = 0;
  private lastCommittedZero: Float32Array | null = null;

  /**
   * `null` when the runtime has no chaperone interface or no standing zero pose yet (SteamVR can
   * attach PetPlay before the chaperone is loaded; the host retries). `quiet` skips the log.
   */
  static tryCreate(
    pointer: number | bigint | null | undefined,
    quiet = false,
  ): PlayspaceMover | null {
    if (pointer == null) return null;
    const ptr = Deno.UnsafePointer.create(typeof pointer === "bigint" ? pointer : BigInt(pointer));
    if (!ptr) return null;
    const mover = new PlayspaceMover(new OpenVR.IVRChaperoneSetup(ptr));
    const liveZero = mover.readZeroPose();
    if (!liveZero) {
      if (!quiet) {
        LogChannel.log(
          "webxrv2",
          "[space move] no standing zero pose yet; staying in Standing and retrying",
        );
      }
      return null;
    }

    let anchor = liveZero;
    const saved = readPersistedSpaceMove();
    if (saved?.dirty && matricesApproxEqual(liveZero, saved.committedZero, 2e-3)) {
      const cleanZero = new Float32Array(saved.cleanZero);
      if (saved.pid === Deno.pid) {
        // Same PetPlay process (e.g. `webxr` hot-reload): keep active Space Move intact,
        // but anchor `playspaceFrame` to the true un-moved room zero so nothing drifts.
        anchor = cleanZero;
        mover.lastCommittedZero = new Float32Array(saved.committedZero);
        playspaceFrame.setAnchor(anchor);
        playspaceFrame.setStandingZeroPose(liveZero);
        LogChannel.log(
          "webxrv2",
          `[space move] preserved clean room anchor across reload (${anchor[12].toFixed(3)}, ${
            anchor[13].toFixed(3)
          }, ${anchor[14].toFixed(3)})`,
        );
      } else {
        // Fresh PetPlay / SteamVR boot after exiting while space-moved: restore SteamVR to cleanZero!
        anchor = cleanZero;
        playspaceFrame.setAnchor(anchor);
        mover.commit(cleanZero, liveZero, mover.readLiveBounds(), false);
        LogChannel.log(
          "webxrv2",
          `[space move] restored clean room zero on boot (${anchor[12].toFixed(3)}, ${
            anchor[13].toFixed(3)
          }, ${anchor[14].toFixed(3)})`,
        );
      }
    } else {
      if (saved?.dirty) {
        // SteamVR's standing zero changed externally (e.g. Room Setup); clear stale dirty flag.
        writePersistedSpaceMove({
          dirty: false,
          pid: Deno.pid,
          cleanZero: Array.from(liveZero),
          committedZero: Array.from(liveZero),
        });
      }
      playspaceFrame.setAnchor(anchor);
      LogChannel.log(
        "webxrv2",
        `[space move] anchored at standing zero (${anchor[12].toFixed(3)}, ${
          anchor[13].toFixed(3)
        }, ${anchor[14].toFixed(3)})`,
      );
    }

    activeMover = mover;
    return mover;
  }

  private constructor(setup: OpenVR.IVRChaperoneSetup) {
    this.setup = setup;
  }

  get dragging(): boolean {
    return this.drag != null;
  }

  /** Dragging, or so soon after our own commit that SteamVR's events are still about it. */
  get movedRecently(): boolean {
    return this.drag != null || Date.now() - this.lastCommittedAt < 4000;
  }

  /**
   * Once per frame, after input. `leftHand` is the left controller position in PetPlay's frame,
   * `null` when it is not tracked (an active drag pauses rather than ends).
   */
  update(held: boolean, leftHand: ArrayLike<number> | null): void {
    if (!held) {
      if (this.drag) {
        this.drag = null;
        if (this.lastCommittedZero) {
          writePersistedSpaceMove({
            dirty: !matricesApproxEqual(this.lastCommittedZero, playspaceFrame.petplayToRaw, 1e-3),
            pid: Deno.pid,
            cleanZero: Array.from(playspaceFrame.petplayToRaw),
            committedZero: Array.from(this.lastCommittedZero),
          });
        }
        pulseHand("left", "click");
        LogChannel.log("webxrv2", "[space move] end drag");
      }
      return;
    }
    if (!leftHand) return;
    const raw = this.handToRaw(leftHand);
    if (!this.drag) {
      const start = this.readZeroPose();
      if (!start) return;
      this.drag = { start, hand: raw, last: raw, bounds: this.readLiveBounds() };
      pulseHand("left", "click");
      LogChannel.log("webxrv2", "[space move] start drag");
      return;
    }
    const d = this.drag;
    const sx = raw[0] - d.last[0], sy = raw[1] - d.last[1], sz = raw[2] - d.last[2];
    if (sx * sx + sy * sy + sz * sz > MAX_STEP_SQ) return;
    d.last = raw;
    this.zero.set(d.start);
    this.zero[12] += raw[0] - d.hand[0];
    this.zero[13] += raw[1] - d.hand[1];
    this.zero[14] += raw[2] - d.hand[2];
    this.commit(this.zero, d.start, d.bounds);
  }

  /** Put the playspace back where it was when PetPlay attached. */
  reset(): void {
    this.drag = null;
    const current = this.readZeroPose();
    if (!current) return;
    this.zero.set(playspaceFrame.petplayToRaw);
    this.commit(this.zero, current, this.readLiveBounds(), false);
    LogChannel.log("webxrv2", "[space move] reset");
  }

  /** Reset only when currently offset from the clean anchor. */
  resetIfDirty(): boolean {
    if (!this.lastCommittedZero) return false;
    if (matricesApproxEqual(this.lastCommittedZero, playspaceFrame.petplayToRaw, 1e-3)) {
      return false;
    }
    this.reset();
    return true;
  }

  /** Re-anchor to the live standing zero pose unless this mover is actively dragging or the pose is our own SpaceDrag commit. */
  reanchor(): boolean {
    if (this.movedRecently) {
      return false;
    }
    const anchor = this.readZeroPose();
    if (!anchor) return false;
    if (this.lastCommittedZero && matricesApproxEqual(anchor, this.lastCommittedZero, 1e-3)) {
      return false;
    }
    if (matricesApproxEqual(anchor, playspaceFrame.petplayToRaw, 1e-3)) {
      return false;
    }
    this.lastCommittedZero = null;
    playspaceFrame.setAnchor(anchor);
    LogChannel.log(
      "webxrv2",
      `[space move] re-anchored at standing zero (${anchor[12].toFixed(3)}, ${
        anchor[13].toFixed(3)
      }, ${anchor[14].toFixed(3)})`,
    );
    return true;
  }

  /** Stop using the chaperone; PetPlay falls back to Standing. */
  dispose(): void {
    this.drag = null;
    if (activeMover === this) activeMover = null;
    playspaceFrame.setAnchor(null);
  }

  /**
   * Write `zero` as the live standing zero pose. `bounds` were in the standing coordinates of
   * `before`; they are rewritten so each corner keeps its physical place.
   */
  private commit(
    zero: Float32Array,
    before: Float32Array,
    bounds: Float32Array | null,
    dirty = true,
  ): void {
    writeRows(zero, this.rows);
    this.setup.SetWorkingStandingZeroPoseToRawTrackingPose(this.rowsPtr);
    if (bounds && bounds.length > 0) {
      multiply(invertRigid(zero, this.inverse), before, this.boundsXform);
      const moved = new Float32Array(bounds.length);
      transformCornersXz(this.boundsXform, bounds, moved);
      this.setup.SetWorkingCollisionBoundsInfo(
        Deno.UnsafePointer.of(moved) as Deno.PointerValue<OpenVR.HmdQuad>,
        moved.length / QUAD_FLOATS,
      );
    }
    this.setup.CommitWorkingCopy(OpenVR.ChaperoneConfigFile.EChaperoneConfigFile_Live);
    this.lastCommittedAt = Date.now();
    if (!this.lastCommittedZero) this.lastCommittedZero = new Float32Array(16);
    this.lastCommittedZero.set(zero);
    if (!dirty) {
      writePersistedSpaceMove({
        dirty: false,
        pid: Deno.pid,
        cleanZero: Array.from(playspaceFrame.petplayToRaw),
        committedZero: Array.from(zero),
      });
    }
    playspaceFrame.setStandingZeroPose(zero);
  }

  /** The live standing zero pose, column-major. */
  private readZeroPose(): Float32Array | null {
    this.setup.RevertWorkingCopy();
    if (!this.setup.GetWorkingStandingZeroPoseToRawTrackingPose(this.rowsPtr)) return null;
    const out = new Float32Array(16);
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 4; col++) out[col * 4 + row] = this.rows[row * 4 + col];
    }
    out[15] = 1;
    return out;
  }

  /**
   * Live SteamVR collision bounds transformed from current Standing into PetPlay's anchored
   * {@link playspaceFrame} (`Z0⁻¹ · Z`).
   */
  readLiveBoundsInPetplayFrame(): Float32Array | null {
    const bounds = this.readLiveBounds();
    if (!bounds || bounds.length === 0) return null;
    if (!playspaceFrame.active) return bounds;
    const currentZero = this.readZeroPose();
    if (!currentZero) return bounds;
    const xform = multiply(playspaceFrame.rawToPetplay, currentZero);
    const out = new Float32Array(bounds.length);
    transformCornersXz(xform, bounds, out);
    return out;
  }

  private readLiveBounds(): Float32Array | null {
    const count = P.Uint32P<number>();
    this.setup.GetLiveCollisionBoundsInfo(null, count);
    const n = new Deno.UnsafePointerView(count).getUint32();
    if (n === 0) return null;
    const quads = new Float32Array(n * QUAD_FLOATS);
    const ok = this.setup.GetLiveCollisionBoundsInfo(
      Deno.UnsafePointer.of(quads) as Deno.PointerValue<OpenVR.HmdQuad>,
      count,
    );
    return ok ? quads : null;
  }

  private handToRaw(p: ArrayLike<number>): [number, number, number] {
    const m = playspaceFrame.petplayToRaw;
    return [
      m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
      m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
      m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
    ];
  }
}

/** Element-wise approximate equality for 4×4 rigid matrices. */
export function matricesApproxEqual(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  eps = 1e-3,
): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > eps) return false;
  }
  return true;
}

/** Column-major 4×4 → row-major 3×4 (`HmdMatrix34_t`). */
export function writeRows(m: ArrayLike<number>, out: Float32Array): Float32Array {
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 4; col++) out[row * 4 + col] = m[col * 4 + row];
  }
  return out;
}

/**
 * Corners (xyz triples) through `m`, keeping each corner's height: SteamVR's bounds are walls
 * whose y is floor/ceiling, and a vertical drag must not stretch them. Like WayVR's.
 */
export function transformCornersXz(
  m: ArrayLike<number>,
  corners: Float32Array,
  out: Float32Array,
): Float32Array {
  for (let i = 0; i < corners.length; i += 3) {
    const x = corners[i], y = corners[i + 1], z = corners[i + 2];
    out[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
    out[i + 1] = y;
    out[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }
  return out;
}
