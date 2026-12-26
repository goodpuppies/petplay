/**
 * The decoupled renderer's side of a grab carry: smoothing of carried frames and their local
 * offsets on display-rate frames, the release freeze, and its answer to the worker.
 *
 * `overlayRenderOwner` drives it with OpenVR's controller poses and its own frame clock; the
 * `carryrigid` playtest drives the same object with the worker's real messages in `--novr`.
 */
import * as THREE from "three";
import { CarrySmoother } from "./environment/grabSmoothing.ts";
import {
  type CarryPush,
  carryPushTiming,
  pushedLocal,
  PushTrack,
} from "./environment/carryPush.ts";
import {
  followFrame,
  followKey,
  type FollowPair,
  type RenderAnchor,
  type RenderAnchors,
  type RenderAnchorSpace,
  resolveRenderAnchors,
} from "./overlayRenderTracking.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";

/** A released grab whose landed scene never arrives stops holding after this long. */
export const FOLLOW_FREEZE_MAX_MS = 1000;

export type FollowFreeze = {
  pose: number[];
  at: number;
  /**
   * A release mid-push holds the controller frame (`pose`) while the push replays to its final
   * sample (`until`, epoch ms); its answer (`answers`) then tells the worker where to land.
   */
  until?: number;
};

/** Apart from the freezes, which the renderer's status report sends: a function cannot be sent. */
const answers = new WeakMap<FollowFreeze, (pose: number[]) => void>();

export class RendererCarry {
  /** Released carries held at their last shown frame until the landed scene arrives. */
  readonly freezes = new Map<string, FollowFreeze>();
  /** Smoothed carries by follow key, stepped once per rendered frame. */
  private readonly smoothers = new Map<string, { smoother: CarrySmoother; renderFrame: number }>();
  /** Push timelines by follow key, and the offset each was last shown at (`carryPush.ts`). */
  private readonly pushTracks = new Map<string, PushTrack>();
  private readonly shownPush = new Map<string, THREE.Vector3>();
  private readonly shownPushAt = new Map<string, number>();
  private readonly scratch = new THREE.Matrix4();
  private readonly pushedScratch = new THREE.Matrix4();
  private readonly seedLocal = new THREE.Matrix4();
  private readonly seedFrame = new THREE.Matrix4();

  /** `FOLLOWSTART`: a new grab owns the carry; drop any release freeze and smoothing state. */
  start(key: string): { hadFreeze: boolean; hadSmooth: boolean } {
    const hadFreeze = this.freezes.delete(key);
    const hadSmooth = this.smoothers.delete(key);
    this.pushTracks.delete(key);
    this.shownPush.delete(key);
    this.shownPushAt.delete(key);
    return { hadFreeze, hadSmooth };
  }

  /**
   * `FOLLOWRELEASE`: freezes the carry where it is drawn. `pose` is the frame to answer the worker
   * with, or null when there is nothing to answer with; `unsmoothedFrame` is the follow frame for
   * a rigid carry. A carry let go mid-push (`finalPush` still ahead of what it showed) holds its
   * controller frame and replays the push to the end first: `deferred`, and `answer` gets the
   * pose once it gets there, so the landing (`pose × final offset`) continues it seamlessly.
   */
  release(
    key: string,
    smoothing: number | undefined,
    unsmoothedFrame: () => ArrayLike<number> | null | undefined,
    nowMs: number,
    finalPush?: CarryPush,
    answer?: (pose: number[]) => void,
  ): { pose: number[] | null; hadSmooth: boolean; deferred: boolean } {
    const smoothed = this.smoothers.get(key);
    let pose: number[] | null = null;
    if (smoothed) {
      pose = Array.from(smoothed.smoother.frame.elements);
    } else if (!smoothing) {
      const frame = unsmoothedFrame();
      pose = frame ? Array.from(frame) : null;
    }
    const shownAt = this.shownPushAt.get(key);
    const deferred = pose != null && finalPush != null && shownAt != null && finalPush.at > shownAt;
    if (deferred) this.pushTracks.get(key)?.add(finalPush);
    if (pose) {
      const freeze: FollowFreeze = deferred
        ? { pose, at: nowMs, until: finalPush!.at }
        : { pose, at: nowMs };
      if (deferred && answer) answers.set(freeze, answer);
      this.freezes.set(key, freeze);
    }
    return { pose, hadSmooth: !!smoothed, deferred };
  }

  /** `FOLLOWFREEZEUPDATE`: the worker landed on another presenter's pose; hold there instead. */
  freezeUpdate(key: string, pose: number[], nowMs: number): void {
    const freeze = this.freezes.get(key);
    if (freeze) {
      freeze.pose = pose;
      freeze.at = nowMs;
    }
  }

  /**
   * Places every anchored item of `payload` for one rendered frame. `carryFrame` gives a one-hand
   * carry's fresh controller frame (the unpredicted pose times the anchor offset), if any.
   */
  resolve(
    payload: WebXRRaythreeRenderPayload,
    anchors: RenderAnchors,
    options: {
      renderFrame: number;
      nowMs: number;
      /** The clock the smoothing steps by, if frames are displayed more evenly than `nowMs`. */
      displayMs?: number;
      displayPeriodMs: number;
      sceneAgeSeconds: number;
      /** The vsync (epoch ms) this frame is presented at; push timelines replay for it. */
      presentAtMs: number;
      carryFrame?: (space: RenderAnchorSpace) => ArrayLike<number> | null | undefined;
      spaceCounts?: Partial<Record<RenderAnchorSpace, number>>;
    },
  ): number {
    const { renderFrame, nowMs } = options;
    const pushAt = options.presentAtMs - carryPushTiming.delayMs;
    const followAnchors: Record<string, number[]> = {};
    for (const [key, freeze] of this.freezes) followAnchors[key] = freeze.pose;
    const followCounts: Partial<Record<string, number>> = {};
    const count = resolveRenderAnchors(
      payload,
      anchors,
      options.spaceCounts,
      followAnchors,
      followCounts,
      (key, frame, amount, anchor, itemWorldMatrix) =>
        this.smoothFollow(key, frame, amount, anchor, itemWorldMatrix, options),
      options.sceneAgeSeconds,
      (localMatrix, anchor, key, frozen) => {
        let track = this.pushTracks.get(key);
        if (!track) this.pushTracks.set(key, track = new PushTrack());
        track.add(anchor.push);
        let shown = this.shownPush.get(key);
        if (!shown) this.shownPush.set(key, shown = new THREE.Vector3());
        // A release replays the push on to its final sample, then holds there.
        const until = frozen ? this.freezes.get(key)?.until : undefined;
        if (frozen && until == null) {
          return pushedLocal(localMatrix, anchor.push.offset, shown, this.pushedScratch).elements;
        }
        const at = Math.min(pushAt, until ?? Infinity);
        track.offsetAt(at, shown, frozen ? 0 : carryPushTiming.extrapolateMs);
        this.shownPushAt.set(key, at);
        return pushedLocal(localMatrix, anchor.push.offset, shown, this.pushedScratch).elements;
      },
    );
    for (const [key, entry] of this.smoothers) {
      if (entry.renderFrame !== renderFrame) this.smoothers.delete(key);
    }
    // A release whose push has played out answers the worker now.
    for (const freeze of this.freezes.values()) {
      const answer = answers.get(freeze);
      if (freeze.until != null && answer && pushAt >= freeze.until) {
        answers.delete(freeze);
        answer(freeze.pose);
      }
    }
    // A scene without items carried in a frozen frame is the worker's landed one.
    for (const [key, freeze] of this.freezes) {
      if (!followCounts[key] || nowMs - freeze.at > FOLLOW_FREEZE_MAX_MS) this.freezes.delete(key);
    }
    return count;
  }

  private smoothFollow(
    key: string,
    frame: ArrayLike<number>,
    amount: number,
    anchor: RenderAnchor,
    itemWorldMatrix: ArrayLike<number>,
    options: {
      renderFrame: number;
      nowMs: number;
      displayMs?: number;
      displayPeriodMs: number;
      carryFrame?: (space: RenderAnchorSpace) => ArrayLike<number> | null | undefined;
    },
  ): ArrayLike<number> {
    const stepMs = options.displayMs ?? options.nowMs;
    // A one-hand carry is smoothed from the controller's unpredicted pose, like the display
    // host's carried screens.
    const fresh = anchor.pair ? undefined : options.carryFrame?.(anchor.space);
    if (fresh) frame = fresh;
    let entry = this.smoothers.get(key);
    if (!entry) {
      entry = { smoother: new CarrySmoother(), renderFrame: -1 };
      // Seed from the worker's grab-start hand frame (`itemWorldMatrix * inv(localMatrix)`) so
      // frame 0 glides from the window's resting pose instead of snapping by the hand motion
      // between the worker's grab start and this renderer's first packet.
      if (anchor.localMatrix) {
        this.seedLocal.fromArray(anchor.localMatrix);
        if (Math.abs(this.seedLocal.determinant()) > 1e-12) {
          this.seedFrame.fromArray(itemWorldMatrix).multiply(this.seedLocal.invert());
          entry.smoother.seed(this.seedFrame.elements, stepMs - options.displayPeriodMs);
        }
      }
      this.smoothers.set(key, entry);
    }
    // One step per frame, however many carried items share the frame.
    if (entry.renderFrame !== options.renderFrame) {
      entry.smoother.step(frame, amount, stepMs);
      entry.renderFrame = options.renderFrame;
    }
    return entry.smoother.frame.elements;
  }
}

/** The follow frame for a rigid carry's release, from the anchors last rendered. */
export function renderedFollowFrame(
  anchors: RenderAnchors,
  space: RenderAnchorSpace,
  pair?: FollowPair,
): ArrayLike<number> | null {
  return followFrame(anchors, space, pair)?.elements ?? null;
}
