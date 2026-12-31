/**
 * Carry rigidity: a display with its keyboard attached, laser-grabbed and pushed with the stick.
 *
 * In a headset the display is drawn by the display overlay host and the keyboard by the decoupled
 * renderer: two processes that each place the carry on their own display-rate frames, from
 * messages the worker sends them at different latencies. In the worker the two are rigid, so any
 * change of the keyboard's offset from the display is a judder the user sees between them (it was
 * 30-46 mm while pushing, live, before `carryPush.ts`).
 *
 * `--novr` has neither process, so this script runs both presenters' real carry code in-process
 * (`OverlayPoseDriver`, `RendererCarry`) and feeds them what the worker really sends: the display's
 * pose syncs (`setDisplaySyncTap`), the keyboard's render anchor (`captureRenderAnchor`) and the
 * release/start handshake (`setFollowReleaseSender`, `setFollowStartSender`). A discrete-event
 * rig delivers them late like IPC, wakes each presenter at its own (jittered) phase of a 90 Hz
 * vsync, and samples at each vsync what the compositor would show.
 *
 * Run with `deno task playtest carryrigid --hz=90`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import type { HandState } from "../../utils/overlay-perf-harness.ts";
import { aim, display, RIGHT_ORIGIN, showWindows, squeeze, worldOf } from "./lib/steps.ts";
import {
  captureRenderAnchor,
  followKey,
  getRenderTrackingFollow,
  type RenderAnchor,
  type RenderTrackingFollow,
} from "../../classes/overlayRenderTracking.ts";
import {
  type DisplaySyncMessage,
  setControllerDeviceFrameResolver,
  setDisplaySyncTap,
  setFollowReleaseSender,
  setFollowStartSender,
  settleFollowRelease,
  syncDisplaysNow,
} from "../../classes/environment/controllerDeviceFrames.ts";
import { OverlayPoseDriver, type OverlayPoseInput } from "../../classes/overlayPoseDriver.ts";
import { RendererCarry } from "../../classes/rendererCarry.ts";
import { startFaceTurn } from "../../classes/environment/faceTurn.ts";
import { carryPushTiming } from "../../classes/environment/carryPush.ts";
import {
  getWindowLayerVisible,
  setWindowLayerVisible,
} from "../../classes/environment/windowLayerMode.ts";
import type { WebXRRaythreeRenderPayload } from "../../classes/webxrRaythreeScene.ts";

const VSYNC_MS = 1000 / 90;
const DEVICE = 2;
const SPACE = "right-ray" as const;
const KEY = followKey(SPACE);
const IDENTITY = new THREE.Matrix4().elements;

/**
 * Delivery and wake-up timing, from live traces: the display host's carry loop woke 7-18 ms
 * apart, and the renderer received scenes one to two frames after the worker made them.
 */
const TIMING = {
  displaySyncDelayMs: [1, 4],
  scenePacketDelayMs: [8, 16],
  replyDelayMs: [1, 3],
  displayHostWakeMs: [1, 9],
  rendererWakeMs: [2, 4],
} as const;

/** How far the keyboard may stray from its rigid offset to the display, at any vsync. */
const RIGID_MM = 3;

const between = ([lo, hi]: readonly [number, number]) => lo + Math.random() * (hi - lo);

function keyboard(ctx: PlaytestContext): THREE.Object3D {
  const object = ctx.nodeObject("keyboard");
  if (object == null) throw new Error("the keyboard is not in the scene");
  return object;
}

function followOf(object: THREE.Object3D): RenderTrackingFollow | undefined {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    const follow = getRenderTrackingFollow(node);
    if (follow) return follow;
  }
  return undefined;
}

type Sample = {
  vsync: number;
  phase: string;
  display: THREE.Vector3;
  /** Which way the display faces. */
  turn: THREE.Quaternion;
  keyboard: THREE.Vector3;
};

/**
 * The two presenters and a discrete-event simulation around them on the real clock: deliveries,
 * presenter wake-ups and vsyncs run in timestamp order with their own times, however late this
 * loop gets to them. The worker shares this thread, so stepping on wall time would starve the
 * presenters in a way separate processes are not. Every input is queued at least 1 ms ahead, so
 * the events up to now are final.
 */
class PresenterRig {
  readonly host = new OverlayPoseDriver("carryrigid-host", {
    onTrace: (row) => {
      if (row.k === "rel" && row.id === this.displayKey) {
        this.displayShown = new THREE.Vector3(Number(row.x), Number(row.y), Number(row.z));
        this.displayTurn.set(Number(row.qx), Number(row.qy), Number(row.qz), Number(row.qw))
          .normalize();
      }
    },
  });
  readonly renderer = new RendererCarry();
  /** The controller's pose, as OpenVR would give the presenters. */
  devicePose: number[] = Array.from(IDENTITY);
  /** The host's carry key for the display: its virtual display id, or `__main__`. */
  displayKey = "__main__";
  phase = "rest";
  /** Screens the host dropped (hidden past its removal grace). */
  removed = 0;
  /** The time of the event being processed. */
  clock = 0;
  readonly samples: Sample[] = [];
  private displayShown: THREE.Vector3 | null = null;
  private readonly displayTurn = new THREE.Quaternion();
  private keyboardShown: THREE.Vector3 | null = null;
  private queue: { due: number; run: () => void }[] = [];
  private packet: { payload: WebXRRaythreeRenderPayload; receivedAt: number } | null = null;
  private renderFrame = 0;
  private readonly t0 = performance.now();
  private vsync = 0;
  private hostWake = 0;
  private rendererWake = 0;
  private running = true;
  private loop: Promise<void> | null = null;

  start(): void {
    this.vsync = Math.floor((performance.now() - this.t0) / VSYNC_MS) + 1;
    this.hostWake = this.wakeAt(this.vsync, TIMING.displayHostWakeMs);
    this.rendererWake = this.wakeAt(this.vsync, TIMING.rendererWakeMs);
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  /** Something a presenter receives `delay` ms from now (`from`: when a presenter sent it). */
  deliver(delay: readonly [number, number], run: () => void, from = performance.now()): void {
    this.queue.push({ due: from + between(delay), run });
  }

  /** The display host placing the screen without a carry (an absolute pose sync). */
  displayAt(position: THREE.Vector3, turn: THREE.Quaternion): void {
    this.displayShown = position;
    this.displayTurn.copy(turn);
  }

  scenePacket(surface: { worldMatrix: Float64Array; renderAnchor?: RenderAnchor }): void {
    const payload = {
      leftEye: { frame: { instances: [] } },
      rightEye: { frame: { instances: [] } },
      ui: {
        panels: [],
        texts: [],
        images: [],
        surfaces: [{ surfaceId: "keyboard", ...surface }],
      },
    } as unknown as WebXRRaythreeRenderPayload;
    this.deliver(TIMING.scenePacketDelayMs, () => {
      this.packet = { payload, receivedAt: this.clock };
    });
  }

  private wakeAt(vsync: number, wake: readonly [number, number]): number {
    return this.t0 + (vsync - 1) * VSYNC_MS + between(wake);
  }

  private async run(): Promise<void> {
    while (this.running) {
      const now = performance.now();
      for (;;) {
        let message = -1;
        for (let i = 0; i < this.queue.length; i++) {
          if (message < 0 || this.queue[i].due < this.queue[message].due) message = i;
        }
        const messageAt = message >= 0 ? this.queue[message].due : Infinity;
        const vsyncAt = this.t0 + this.vsync * VSYNC_MS;
        const t = Math.min(messageAt, this.hostWake, this.rendererWake, vsyncAt);
        if (t > now) break;
        this.clock = t;
        if (t === messageAt) this.queue.splice(message, 1)[0].run();
        else if (t === this.hostWake) this.stepHost(t);
        else if (t === this.rendererWake) this.stepRenderer(t);
        else this.sampleVsync();
      }
      await new Promise((resolve) => setTimeout(resolve, 0.5));
    }
  }

  /** The vsync a presenter waking at `t` presents at (epoch ms), as its pacer tells it. */
  private presentAt(t: number): number {
    return performance.timeOrigin + this.t0 + Math.ceil((t - this.t0) / VSYNC_MS) * VSYNC_MS;
  }

  private nextWake(t: number, wake: readonly [number, number]): number {
    return this.wakeAt(Math.ceil((t - this.t0) / VSYNC_MS) + 1, wake);
  }

  private stepHost(t: number): void {
    this.host.stepCarried(t, () => this.devicePose, null, this.presentAt(t));
    const shown = this.host.shownPose(this.displayKey);
    if (shown) {
      this.displayShown = new THREE.Vector3();
      shown.decompose(this.displayShown, this.displayTurn, new THREE.Vector3());
    }
    this.hostWake = this.nextWake(t, TIMING.displayHostWakeMs);
  }

  private stepRenderer(t: number): void {
    this.rendererWake = this.nextWake(t, TIMING.rendererWakeMs);
    if (!this.packet) return;
    const { payload, receivedAt } = this.packet;
    this.renderer.resolve(payload, { [SPACE]: this.devicePose }, {
      renderFrame: ++this.renderFrame,
      nowMs: t,
      displayPeriodMs: VSYNC_MS,
      sceneAgeSeconds: (t - receivedAt) / 1000,
      presentAtMs: this.presentAt(t),
      carryFrame: () => this.devicePose,
    });
    const m = payload.ui.surfaces![0].worldMatrix;
    this.keyboardShown = new THREE.Vector3(Number(m[12]), Number(m[13]), Number(m[14]));
  }

  /** The compositor shows, at a vsync, what both presenters last set before it. */
  private sampleVsync(): void {
    if (this.displayShown && this.keyboardShown) {
      this.samples.push({
        vsync: this.vsync,
        phase: this.phase,
        display: this.displayShown.clone(),
        turn: this.displayTurn.clone(),
        keyboard: this.keyboardShown.clone(),
      });
    }
    this.vsync++;
  }
}

/** Points the worker's carry messages at the rig, the way webxr routes them to the actors. */
function connect(rig: PresenterRig): () => void {
  setControllerDeviceFrameResolver((space) =>
    space === SPACE ? { deviceIndex: DEVICE, deviceToPose: IDENTITY } : null
  );
  // The host destroys a removed display after a grace period unless it is synced again.
  const removing = new Set<string>();
  setDisplaySyncTap((message: DisplaySyncMessage) => {
    if (message.type === "REMOVEVIRTUALDISPLAY") {
      const id = String(message.payload.id);
      rig.deliver(TIMING.displaySyncDelayMs, () => {
        removing.add(id);
        rig.deliver([250, 250], () => {
          if (removing.delete(id)) {
            rig.host.remove(id);
            rig.removed++;
          }
        });
      });
      return;
    }
    if (message.type !== "SYNCDISPLAYPOSE" && message.type !== "SYNCVIRTUALDISPLAY") return;
    const pose = message.payload as unknown as OverlayPoseInput;
    const key = message.type === "SYNCVIRTUALDISPLAY" ? String(message.payload.id) : "__main__";
    rig.deliver(TIMING.displaySyncDelayMs, () => {
      removing.delete(key);
      rig.displayKey = key;
      rig.host.sync(key, 1n, pose);
      if (pose.deviceIndex == null) {
        const m = pose.hmd.m;
        rig.displayAt(
          new THREE.Vector3(m[0][3], m[1][3], m[2][3]),
          new THREE.Quaternion().setFromRotationMatrix(
            // deno-fmt-ignore
            new THREE.Matrix4().set(
              m[0][0], m[0][1], m[0][2], 0,
              m[1][0], m[1][1], m[1][2], 0,
              m[2][0], m[2][1], m[2][2], 0,
              0, 0, 0, 1,
            ),
          ),
        );
      }
    });
  });
  // webxr's FOLLOWRELEASED handler: the first answer lands the window, and the renderer is told
  // to hold where it landed.
  const answer = (seq: number, pose: number[] | null) =>
    rig.deliver(TIMING.replyDelayMs, () => {
      const settled = settleFollowRelease(seq, pose);
      if (settled && pose) {
        rig.deliver(
          TIMING.scenePacketDelayMs,
          () => rig.renderer.freezeUpdate(KEY, pose, rig.clock),
        );
      }
    }, rig.clock);
  setFollowReleaseSender(({ smoothing, push }, seq) => {
    const devicePose = rig.devicePose.slice();
    rig.deliver(TIMING.displaySyncDelayMs, () => {
      rig.host.handleFollowRelease(
        smoothing ? { deviceIndex: DEVICE, seq, replyTo: "webxr", push } : { deviceIndex: DEVICE },
        (_target, s, pose) => answer(s, pose),
        () => devicePose,
      );
    });
    rig.deliver(TIMING.scenePacketDelayMs, () => {
      const { pose, hadSmooth, deferred } = rig.renderer.release(
        KEY,
        smoothing,
        () => devicePose,
        rig.clock,
        push,
        (landing) => answer(seq, landing),
      );
      if (!(smoothing && !hadSmooth) && !deferred) answer(seq, pose);
    });
    return true;
  });
  setFollowStartSender(() => {
    rig.deliver(TIMING.displaySyncDelayMs, () => rig.host.handleFollowStart());
    rig.deliver(TIMING.scenePacketDelayMs, () => rig.renderer.start(KEY));
  });
  return () => {
    setDisplaySyncTap(null);
    setFollowReleaseSender(null);
    setFollowStartSender(null);
    setControllerDeviceFrameResolver(null);
  };
}

function onFrame(ctx: PlaytestContext, cb: () => void): () => void {
  // deno-lint-ignore no-explicit-any
  const internal = (ctx.host as any).rootStore.getState().internal;
  // r3f v10 scheduler: higher priority runs earlier; this runs after the frame's updates.
  return internal.scheduler.register(cb, { priority: -1e9, rootId: internal.rootId });
}

type Run = {
  samples: Sample[];
  /** The keyboard's offset from the display at rest, which a rigid carry keeps. */
  rest: THREE.Vector3;
  /** How far the worker's shipped local offsets strayed from its push stamps (mm). */
  stampDriftMm: number;
  removed: number;
};

/** Runs `script` with the rig connected to the worker, the display and the keyboard. */
async function withRig(
  ctx: PlaytestContext,
  script: (rig: PresenterRig, hand: HandState) => Promise<void>,
): Promise<Run> {
  const hand = ctx.t.input.right as HandState;
  const rig = new PresenterRig();
  const disconnect = connect(rig);
  let stampBase: THREE.Vector3 | null = null;
  let stampDriftMm = 0;
  const stopFrames = onFrame(ctx, () => {
    // The display's own per-frame sync only runs with a display host actor.
    syncDisplaysNow();
    const kb = ctx.nodeObject("keyboard");
    if (kb == null) return;
    kb.updateWorldMatrix(true, false);
    rig.devicePose = Array.from(
      new THREE.Matrix4().compose(
        new THREE.Vector3(...hand.position),
        new THREE.Quaternion(...hand.quaternion),
        new THREE.Vector3(1, 1, 1),
      ).elements,
    );
    const follow = followOf(kb);
    const renderAnchor = captureRenderAnchor(kb, kb.matrixWorld.elements);
    // The stamps must describe the shipped matrices: local position minus push offset is fixed.
    if (follow && renderAnchor?.push) {
      const l = renderAnchor.localMatrix;
      const o = renderAnchor.push.offset;
      const base = new THREE.Vector3(l[12] - o[0], l[13] - o[1], l[14] - o[2]);
      stampBase ??= base.clone();
      stampDriftMm = Math.max(stampDriftMm, base.distanceTo(stampBase) * 1000);
    }
    rig.scenePacket({ worldMatrix: Float64Array.from(kb.matrixWorld.elements), renderAnchor });
  });
  rig.start();
  const rest = worldOf(keyboard(ctx)).position.sub(worldOf(display(ctx)).position);
  try {
    await script(rig, hand);
  } finally {
    hand.joystickY = 0;
    squeeze(ctx, "right", false);
    stopFrames();
    await rig.stop();
    disconnect();
  }
  return { samples: rig.samples, rest, stampDriftMm, removed: rig.removed };
}

/** One grab: push, stop the stick while holding, pull, let go mid-pull. */
function scenario(ctx: PlaytestContext): Promise<Run> {
  return withRig(ctx, async (rig, hand) => {
    aim(ctx, "right", RIGHT_ORIGIN, worldOf(display(ctx)).position);
    await ctx.settle();
    await ctx.frames(10);
    rig.phase = "held";
    squeeze(ctx, "right", true);
    await ctx.frames(15);
    rig.phase = "push";
    hand.joystickY = 0.9;
    await ctx.frames(40);
    rig.phase = "stick-stop";
    hand.joystickY = 0;
    await ctx.frames(30);
    rig.phase = "pull";
    hand.joystickY = -0.9;
    await ctx.frames(30);
    rig.phase = "release-mid-pull";
    squeeze(ctx, "right", false);
    await ctx.frames(4);
    hand.joystickY = 0;
    await ctx.frames(30);
  });
}

/**
 * The windows hidden long enough for the display host to drop the screen's overlay, shown again,
 * then grabbed with a still hand: nothing should move (it teleported on this first grab, live).
 */
function grabAfterHide(ctx: PlaytestContext): Promise<Run> {
  return withRig(ctx, async (rig) => {
    // A carry before hiding, moving the hand, as in use.
    const start = worldOf(display(ctx)).position;
    aim(ctx, "right", RIGHT_ORIGIN, start);
    await ctx.settle();
    rig.phase = "earlier-carry";
    squeeze(ctx, "right", true);
    await ctx.frames(5);
    for (let i = 1; i <= 20; i++) {
      const shift = new THREE.Vector3(0.012 * i, 0.004 * i, 0);
      aim(ctx, "right", RIGHT_ORIGIN.clone().add(shift), start.clone().add(shift));
      await ctx.frames(1);
    }
    squeeze(ctx, "right", false);
    await ctx.frames(20);
    rig.phase = "hidden";
    setWindowLayerVisible(false);
    await ctx.sleep(800);
    setWindowLayerVisible(true);
    await ctx.waitFor(() => getWindowLayerVisible() && ctx.nodeObject("keyboard"), "windows shown");
    rig.phase = "shown";
    await ctx.frames(20);
    aim(ctx, "right", RIGHT_ORIGIN, worldOf(display(ctx)).position);
    await ctx.settle();
    await ctx.frames(5);
    rig.phase = "grab";
    squeeze(ctx, "right", true);
    await ctx.frames(25);
    rig.phase = "released";
    squeeze(ctx, "right", false);
    await ctx.frames(15);
  });
}

/** A frame of the live scene worker: it is often this long, and not the 11 ms of an idle test. */
const LOADED_FRAME_MS = 22;

/**
 * A tilted display grabbed by laser starts its turn to face the head, and is let go `releaseAfter`
 * frames later (never, when undefined). Returns how far it turned, vsync by vsync, in degrees.
 */
async function faceTurn(
  ctx: PlaytestContext,
  start: { position: THREE.Vector3; quaternion: THREE.Quaternion },
  releaseAfter?: number,
): Promise<number[]> {
  await ctx.frames(20);
  const run = await withRig(ctx, async (rig) => {
    const object = display(ctx);
    object.position.copy(start.position);
    object.quaternion.copy(start.quaternion);
    const stopLoad = onFrame(ctx, () => {
      const until = performance.now() + LOADED_FRAME_MS;
      while (performance.now() < until);
    });
    try {
      aim(ctx, "right", RIGHT_ORIGIN, worldOf(object).position);
      await ctx.settle();
      squeeze(ctx, "right", true);
      await ctx.frames(15);
      let target: THREE.Object3D | null = object;
      while (target && !getRenderTrackingFollow(target)) target = target.parent;
      if (!target) throw new Error("the display is not carried");
      rig.phase = "turn";
      startFaceTurn(target, performance.now());
      if (releaseAfter != null) {
        await ctx.frames(releaseAfter);
        squeeze(ctx, "right", false);
      }
      await ctx.frames(30);
      rig.phase = "done";
    } finally {
      stopLoad();
    }
  });
  const steps: number[] = [];
  for (let i = 1; i < run.samples.length; i++) {
    if (run.samples[i].phase !== "turn") continue;
    const angle = run.samples[i].turn.angleTo(run.samples[i - 1].turn);
    steps.push(THREE.MathUtils.radToDeg(angle));
  }
  while (steps.length && steps[0] < 0.05) steps.shift();
  while (steps.length && steps[steps.length - 1] < 0.05) steps.pop();
  return steps;
}

/** How far the display and the keyboard moved from where they rested before `phase`. */
function moveDuring(run: Run, phase: string) {
  const i = run.samples.findIndex((s) => s.phase === phase);
  if (i <= 0) return null;
  const rest = run.samples[i - 1];
  let display = 0, keyboard = 0;
  for (const s of run.samples.slice(i)) {
    if (s.phase !== phase) break;
    display = Math.max(display, s.display.distanceTo(rest.display) * 1000);
    keyboard = Math.max(keyboard, s.keyboard.distanceTo(rest.keyboard) * 1000);
  }
  return { display, keyboard };
}

/**
 * Per phase: how far the keyboard strays from its rigid offset, and the display's worst jerk
 * (change of its per-vsync step, so a snap shows while steady motion does not).
 */
function phases(run: Run) {
  const byPhase = new Map<string, { maxErr: number; maxJerk: number; n: number }>();
  for (let i = 0; i < run.samples.length; i++) {
    const s = run.samples[i];
    const row = byPhase.get(s.phase) ?? { maxErr: 0, maxJerk: 0, n: 0 };
    row.maxErr = Math.max(
      row.maxErr,
      s.keyboard.clone().sub(s.display).distanceTo(run.rest) * 1000,
    );
    if (i >= 2) {
      const [a, b] = [run.samples[i - 2].display, run.samples[i - 1].display];
      const jerk = s.display.clone().sub(b).sub(b.clone().sub(a)).length() * 1000;
      row.maxJerk = Math.max(row.maxJerk, jerk);
    }
    row.n++;
    byPhase.set(s.phase, row);
  }
  return byPhase;
}

/** Push replay settings tried by the sweep step; the first is what ships. */
const SWEEP = [
  { delayMs: 40, extrapolateMs: 25 },
  { delayMs: 40, extrapolateMs: 0 },
  { delayMs: 30, extrapolateMs: 25 },
  { delayMs: 25, extrapolateMs: 25 },
];

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "grab-after-hide",
    run: async (ctx) => {
      const run = await grabAfterHide(ctx);
      const moved = moveDuring(run, "grab");
      if (!ctx.expect(moved, "the grab was sampled")) return;
      ctx.expect(run.removed > 0, "hiding the windows made the display host drop the screen");
      ctx.note(
        `still-hand grab after hide/show moved the display ${moved!.display.toFixed(1)} mm, ` +
          `the keyboard ${moved!.keyboard.toFixed(1)} mm`,
      );
      ctx.expect(
        moved!.display <= RIGID_MM,
        `the display stays put (${moved!.display.toFixed(1)} mm)`,
      );
      ctx.expect(
        moved!.keyboard <= RIGID_MM,
        `the keyboard stays put (${moved!.keyboard.toFixed(1)} mm)`,
      );
    },
  },
  {
    name: "push-stop-release",
    run: async (ctx) => {
      const run = await scenario(ctx);
      ctx.expect(
        run.stampDriftMm < 0.01,
        `the worker's push stamps match the local offsets it ships (${
          run.stampDriftMm.toFixed(3)
        } mm)`,
      );
      const start = new Map<string, number>();
      const strays = run.samples.flatMap((s) => {
        if (!start.has(s.phase)) start.set(s.phase, s.vsync);
        const err = s.keyboard.clone().sub(s.display).distanceTo(run.rest) * 1000;
        return err > RIGID_MM
          ? [`${s.phase}+${s.vsync - start.get(s.phase)!}: ${err.toFixed(1)}`]
          : [];
      });
      if (strays.length) ctx.note(`off at (phase+vsync: mm): ${strays.join(", ")}`);
      for (const [phase, row] of phases(run)) {
        ctx.note(
          `${phase}: ${row.n} vsyncs, keyboard off its rigid offset by up to ${
            row.maxErr.toFixed(1)
          } mm, display jerk up to ${row.maxJerk.toFixed(1)} mm`,
        );
        ctx.expect(
          row.maxErr <= RIGID_MM,
          `${phase}: the keyboard stays within ${RIGID_MM} mm of its offset from the display (${
            row.maxErr.toFixed(1)
          } mm)`,
        );
      }
    },
  },
  {
    name: "face-turn-release",
    run: async (ctx) => {
      const worst = (runs: number[][]) =>
        runs.map((steps) => Math.max(...steps)).sort((a, b) => a - b)[runs.length >> 1];
      const report = (name: string, runs: number[][]) => {
        for (const steps of runs) {
          ctx.note(
            `${name}: ${
              steps.reduce((a, b) => a + b, 0).toFixed(1)
            } deg in ${steps.length} vsyncs: ${steps.map((step) => step.toFixed(1)).join(" ")}`,
          );
        }
      };
      const object = display(ctx);
      const start = {
        position: object.position.clone(),
        quaternion: object.quaternion.clone()
          .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.7)),
      };
      const total = (steps: number[]) => steps.reduce((a, b) => a + b, 0);
      const held: number[][] = [], released: number[][] = [];
      for (let i = 0; i < 3; i++) held.push(await faceTurn(ctx, start));
      for (let i = 0; i < 5; i++) released.push(await faceTurn(ctx, start, 1 + i % 3));
      report("held", held);
      report("let go", released);
      const furthest = Math.max(...released.map(total)), wanted = Math.max(...held.map(total));
      ctx.expect(
        Math.abs(furthest - wanted) < 1,
        `let go mid-turn, the window never turns back (${furthest.toFixed(1)} deg in all, held ${
          wanted.toFixed(1)
        })`,
      );
      ctx.expect(
        worst(released) <= worst(held) * 1.25,
        `let go mid-turn, the window turns no more abruptly than held (${
          worst(released).toFixed(1)
        } deg a vsync, held ${worst(held).toFixed(1)})`,
      );
    },
  },
  {
    // Not a check: how rigid each push replay setting keeps the keyboard, to choose the delay.
    name: "sweep-push-replay",
    run: async (ctx) => {
      const shipped = { ...carryPushTiming };
      try {
        for (const setting of SWEEP) {
          Object.assign(carryPushTiming, setting);
          let worst = 0;
          for (const row of phases(await scenario(ctx)).values()) {
            worst = Math.max(worst, row.maxErr);
          }
          ctx.note(
            `delay ${setting.delayMs} ms, extrapolate ${setting.extrapolateMs} ms: keyboard off by up to ${
              worst.toFixed(1)
            } mm`,
          );
        }
      } finally {
        Object.assign(carryPushTiming, shipped);
      }
    },
  },
];
