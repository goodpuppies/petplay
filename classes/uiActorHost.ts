/**
 * Reusable 0 Hz-idle IR publishing & lifecycle host for secondary UI actors
 * (e.g. `settingsUi`, `chromeUi`) in PetPlay's multi-source IR architecture.
 *
 * Design:
 * - Sleeps at 0 Hz (no timers, no `advance()`, no allocations) whenever no hand
 *   is focused on this actor, `activeSpringCount() === 0`, and no dirty frames remain.
 * - Wakes immediately on `wake()`, `handleRayFocus()`, or credit return after a
 *   coalesced frame.
 * - Publishes compact `OverlayScenePacket`s tagged with `sourceId` + `ackTarget`
 *   using `OverlaySceneCredit` backpressure and `OverlaySceneWireEncoder`.
 */
import {
  OverlayAssetCache,
  OverlaySceneCredit,
  type SceneDelivery,
} from "./overlaySceneDelivery.ts";
import {
  type OverlayScenePacket,
  OverlaySceneWireEncoder,
} from "./overlaySceneWire.ts";
import type { WebXRRaythreeRenderPayload } from "./webxrRaythreeScene.ts";
import type { ArbiterHand, CursorPlane } from "./overlayRayArbiter.ts";

export type RayFocusMessage = {
  hand: ArbiterHand;
  sourceId: string;
  focused: boolean;
  surfaceId: string | null;
  distance: number;
  cursorPlane: CursorPlane | null;
  otherActorBehind?: number | null;
};

/**
 * The trigger and squeeze a UI actor acts on for one hand. A button already held when the hand's
 * ray focus arrives was pressed for something else (a squeeze that grabbed a display behind the
 * wrist menu, then swept the ray across it): it counts only once released and pressed again, so
 * one press never grabs or clicks in two actors.
 */
export class FocusButtonGate {
  private pending = true;
  private blockTrigger = false;
  private blockSqueeze = false;

  /** The hand's ray focus arrived (from unfocused). */
  focus(): void {
    this.pending = true;
  }

  filter(trigger: boolean, squeeze: boolean): { trigger: boolean; squeeze: boolean } {
    if (this.pending) {
      this.pending = false;
      this.blockTrigger = trigger;
      this.blockSqueeze = squeeze;
    }
    if (!trigger) this.blockTrigger = false;
    if (!squeeze) this.blockSqueeze = false;
    return { trigger: trigger && !this.blockTrigger, squeeze: squeeze && !this.blockSqueeze };
  }
}

export type UiActorHostOptions = {
  sourceId: string;
  ackTarget: string;
  /** Target frame interval while active (default ~11.1 ms = 90 Hz). */
  activeIntervalMs?: number;
  /** Steps one simulation/R3F frame and returns the latest extracted payload. */
  stepAndExtract: (nowMs: number) => WebXRRaythreeRenderPayload | null;
  /** Returns number of active UI springs (keeps the loop ticking until springs settle). */
  getActiveSpringCount?: () => number;
  /** Sends an encoded packet to `overlayRenderOwner`. */
  sendPacket: (packet: OverlayScenePacket) => void;
  /** Optional hook called when this actor's ray focus changes. */
  onRayFocus?: (msg: RayFocusMessage) => void;
};

export class UiActorHost {
  readonly sourceId: string;
  readonly ackTarget: string;
  private readonly activeIntervalMs: number;
  private readonly stepAndExtract: UiActorHostOptions["stepAndExtract"];
  private readonly getActiveSpringCount: () => number;
  private readonly sendPacket: UiActorHostOptions["sendPacket"];
  private readonly onRayFocus?: UiActorHostOptions["onRayFocus"];

  private readonly assetCache = new OverlayAssetCache();
  private credit = new OverlaySceneCredit(1, 1000);
  private encoder = new OverlaySceneWireEncoder();
  private readonly focusedHands = new Set<ArbiterHand>();

  private dirtyFrames = 0;
  private pendingCoalesced = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** In a scheduled tick, which schedules the next one itself, a frame interval later. */
  private ticking = false;
  private sentPackets = 0;
  private steppedFrames = 0;

  constructor(options: UiActorHostOptions) {
    this.sourceId = options.sourceId;
    this.ackTarget = options.ackTarget;
    this.activeIntervalMs = options.activeIntervalMs ?? (1000 / 90);
    this.stepAndExtract = options.stepAndExtract;
    this.getActiveSpringCount = options.getActiveSpringCount ?? (() => 0);
    this.sendPacket = options.sendPacket;
    this.onRayFocus = options.onRayFocus;
  }

  /** True when this actor has active work (focused hand, running springs, or dirty frames). */
  isActive(): boolean {
    if (this.stopped) return false;
    return this.focusedHands.size > 0 || this.dirtyFrames > 0 || this.getActiveSpringCount() > 0;
  }

  /** True when the actor is currently sleeping at 0 Hz with no scheduled timer. */
  isSleeping(): boolean {
    return this.timer === null && !this.isActive();
  }

  /** Wakes the actor for at least `frames` ticks (default 2: commit + settled extract). */
  wake(frames = 2): void {
    if (this.stopped) return;
    if (frames > this.dirtyFrames) this.dirtyFrames = frames;
    this.scheduleNext(0);
  }

  /** Handles a `RAYFOCUS` message from `overlayRenderOwner`. */
  handleRayFocus(msg: RayFocusMessage): void {
    if (msg.sourceId !== this.sourceId) return;
    if (msg.focused) this.focusedHands.add(msg.hand);
    else this.focusedHands.delete(msg.hand);
    this.onRayFocus?.(msg);
    // Wake for 2 frames so hover-in or hover-out state commits and publishes.
    this.wake(2);
  }

  /** Handles a `WEBXRVIEWFRAMEACK` message from `overlayRenderOwner`. */
  handleAck(delivery: SceneDelivery | undefined): void {
    if (!delivery) return;
    this.credit.acknowledge(delivery);
    this.encoder.acknowledge(delivery);
    if (this.pendingCoalesced && !this.stopped) {
      this.pendingCoalesced = false;
      this.wake(1);
    }
  }

  /** Resets wire/credit state (e.g. after `REMOVEOVERLAYSOURCE` or `overlayRenderOwner` restart). */
  resetTransport(wakeAfter = false): void {
    this.credit = new OverlaySceneCredit(1, 1000);
    this.encoder = new OverlaySceneWireEncoder();
    this.pendingCoalesced = false;
    if (wakeAfter) this.wake(1);
  }

  /** Runs one tick synchronously (also used directly by unit tests). */
  tickOnce(nowMs = performance.now()): boolean {
    if (this.stopped) return false;
    if (this.dirtyFrames > 0) this.dirtyFrames--;
    this.steppedFrames++;

    const raw = this.stepAndExtract(nowMs);
    if (!raw) return false;

    this.assetCache.remember(raw.leftEye.assets);
    this.credit.reclaimExpired(nowMs);
    const prepared = this.credit.prepare(this.assetCache, nowMs);
    if (!prepared) {
      this.pendingCoalesced = true;
      return false;
    }

    const delivery: SceneDelivery = {
      ...prepared.delivery,
      sourceId: this.sourceId,
      ackTarget: this.ackTarget,
    };
    const sameEye = raw.leftEye === raw.rightEye;
    const leftEye = { ...raw.leftEye, assets: prepared.assets };
    const payload: WebXRRaythreeRenderPayload = {
      ...raw,
      delivery,
      leftEye,
      rightEye: sameEye ? leftEye : { ...raw.rightEye, assets: prepared.assets },
    };

    const packet = this.encoder.encode(payload);
    packet.sourceId = this.sourceId;
    packet.ackTarget = this.ackTarget;
    this.sentPackets++;
    this.sendPacket(packet);
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.focusedHands.clear();
    this.dirtyFrames = 0;
    this.pendingCoalesced = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  getStats() {
    return {
      sourceId: this.sourceId,
      sleeping: this.isSleeping(),
      focusedHands: [...this.focusedHands],
      dirtyFrames: this.dirtyFrames,
      steppedFrames: this.steppedFrames,
      sentPackets: this.sentPackets,
      expiredCredits: this.credit.expired,
    };
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped || this.ticking || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const started = performance.now();
      this.ticking = true;
      try {
        this.tickOnce(started);
      } finally {
        this.ticking = false;
      }
      if (this.isActive()) {
        const elapsed = performance.now() - started;
        this.scheduleNext(Math.max(1, this.activeIntervalMs - elapsed));
      }
    }, delayMs);
  }
}
