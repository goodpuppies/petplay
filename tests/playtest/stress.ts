/**
 * Heavy-duty interactive stress & judder playtest.
 *
 * Goes beyond single-window smoke/judder checks to reproduce frame drops and stalls under
 * realistic power-user and multiplayer load:
 *
 *   1. build-hierarchy         — 3-display + hinged keyboard hierarchy with active workspace feeds
 *   2. hierarchy-move-resize   — grabbing, sweeping, joystick push/pull, and one-hand scaling the tree
 *   3. edit-mode-and-settings  — toggling Advanced Edit Mode with the 3-display tree, sweeping
 *                                toolbars across displays, opening Display Settings & flipping
 *                                curve/opacity/auto-hide
 *   4. child-hinge-sweep       — grabbing and swinging a hinged child display
 *   5. multiplayer-chaos       — live fake peer with shared/remote displays + rapid pose & pointer
 *                                updates while locally sweeping the hierarchy
 *
 * Run with:
 *   deno task playtest stress --hz=90
 *   deno task playtest stress --profile --hz=90
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { type PlaytestContext, type PlaytestStep, WRIST_MAIN } from "../../utils/playtest.ts";
import {
  aim,
  display,
  LEFT_ORIGIN,
  openSettings,
  press,
  rootDisplayId,
  showWindows,
  squeeze,
  worldOf,
} from "./lib/steps.ts";
import {
  editSpatialGraph,
  getSpatialGraph,
} from "../../classes/environment/workspaceLayoutStore.ts";
import {
  assignWorkspaceOutput,
  spawnHingedDisplay,
} from "../../classes/environment/spatialGraph.ts";
import { getToolEditMode, setToolEditMode } from "../../classes/environment/toolEditMode.ts";
import { type ActorId, PostMan, resolveActorId } from "../../submodules/stageforge/mod.ts";

type FrameStats = {
  frames: number;
  worstUpdateMs: number;
  updateOver4ms: number;
  updateOver8ms: number;
  intervals: number[];
};

function startFrameProbe(ctx: PlaytestContext, perFrame?: (frame: number) => void) {
  // deno-lint-ignore no-explicit-any
  const internal = (ctx.host as any).rootStore.getState().internal;
  const stats: FrameStats = {
    frames: 0,
    worstUpdateMs: 0,
    updateOver4ms: 0,
    updateOver8ms: 0,
    intervals: [],
  };
  let start = 0;
  let last = 0;
  const first = internal.scheduler.register(() => {
    start = performance.now();
  }, { priority: 1e9, rootId: internal.rootId });
  const end = internal.scheduler.register(() => {
    const now = performance.now();
    const cost = now - start;
    if (cost > stats.worstUpdateMs) stats.worstUpdateMs = cost;
    if (cost > 4) stats.updateOver4ms++;
    if (cost > 8) stats.updateOver8ms++;
    if (last > 0) stats.intervals.push(now - last);
    last = now;
    perFrame?.(stats.frames);
    stats.frames++;
  }, { priority: -1e9, rootId: internal.rootId });
  return {
    stats,
    stop: () => {
      first();
      end();
    },
  };
}

function formatStats(label: string, s: FrameStats): string {
  const sorted = [...s.intervals].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  const over16 = s.intervals.filter((v) => v > 16.7).length;
  const over25 = s.intervals.filter((v) => v > 25).length;
  const maxInterval = sorted.at(-1) ?? 0;
  return `${label}: frames=${s.frames} updMax=${s.worstUpdateMs.toFixed(1)}ms ` +
    `(>4ms:${s.updateOver4ms} >8ms:${s.updateOver8ms}) ` +
    `dt p50=${q(0.5).toFixed(1)} p95=${q(0.95).toFixed(1)} p99=${q(0.99).toFixed(1)} ` +
    `max=${maxInterval.toFixed(1)}ms (>16.7ms:${over16} >25ms:${over25})`;
}

function displayNodes() {
  const graph = getSpatialGraph();
  return Object.values(graph?.nodes ?? {}).filter((n) => n.kind === "display");
}

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "build-hierarchy",
    run: async (ctx) => {
      const rootId = rootDisplayId();
      if (rootId == null) throw new Error("no root display");
      const probe = startFrameProbe(ctx);
      const syntheticOutputs = [
        {
          id: "stress-out-0",
          name: "DP-1",
          priority: 1,
          logicalX: 0,
          logicalY: 0,
          logicalWidth: 1920,
          logicalHeight: 1080,
          crop: { x: 0, y: 0, width: 1920, height: 1080 },
        },
        {
          id: "stress-out-1",
          name: "DP-2",
          priority: 2,
          logicalX: 1920,
          logicalY: 0,
          logicalWidth: 1920,
          logicalHeight: 1080,
          crop: { x: 1920, y: 0, width: 1920, height: 1080 },
        },
        {
          id: "stress-out-2",
          name: "HDMI-1",
          priority: 3,
          logicalX: 3840,
          logicalY: 0,
          logicalWidth: 1920,
          logicalHeight: 1080,
          crop: { x: 3840, y: 0, width: 1920, height: 1080 },
        },
      ];
      editSpatialGraph((graph) => {
        let next = spawnHingedDisplay(graph, rootId, "right");
        next = spawnHingedDisplay(next, rootId, "left");
        let idx = 0;
        for (const node of Object.values(next.nodes)) {
          if (node.kind === "display") {
            const out = syntheticOutputs[idx % syntheticOutputs.length];
            next = assignWorkspaceOutput(next, node.id, out.id, syntheticOutputs);
            idx++;
          }
        }
        return next;
      });
      await ctx.waitFor(
        () => displayNodes().length >= 3 && displayNodes().every((n) => ctx.nodeObject(n.id) != null),
        "3 displays mounted in hierarchy",
      );
      await ctx.sleep(400);
      probe.stop();
      ctx.note(`displays=${displayNodes().length} ${formatStats("build-hierarchy", probe.stats)}`);
    },
  },
  {
    name: "hierarchy-move-resize",
    run: async (ctx) => {
      const target = display(ctx);
      const { position: start, right } = worldOf(target);
      const up = new THREE.Vector3(0, 1, 0);
      aim(ctx, "left", LEFT_ORIGIN, start);
      await ctx.sleep(150);
      squeeze(ctx, "left", true);
      await ctx.sleep(100);

      const probe = startFrameProbe(ctx, (frame) => {
        const t = frame / 90;
        const offset = right.clone().multiplyScalar(0.18 * Math.sin(2 * Math.PI * 0.8 * t))
          .addScaledVector(up, 0.06 * Math.sin(2 * Math.PI * 1.2 * t));
        aim(ctx, "left", LEFT_ORIGIN.clone().add(offset), start.clone().add(offset));
        // Alternate joystick push/pull and trigger one-hand scale during the carry.
        ctx.t.input.left.joystickY = Math.sin(2 * Math.PI * 0.6 * t) * 0.6;
        ctx.t.input.left.trigger = frame >= 60 && frame < 140;
      });
      await ctx.sleep(2600);
      probe.stop();

      ctx.t.input.left.trigger = false;
      ctx.t.input.left.joystickY = 0;
      aim(ctx, "left", LEFT_ORIGIN, start);
      await ctx.sleep(100);
      squeeze(ctx, "left", false);
      ctx.t.parkLeftHand();
      await ctx.settle();
      ctx.note(formatStats("move-resize", probe.stats));
    },
  },
  {
    name: "edit-mode-and-settings",
    run: async (ctx) => {
      const probe = startFrameProbe(ctx);

      // Toggle Advanced Edit Mode ON/OFF/ON so all grabbox outlines, snap slots, and toolbars fire.
      for (const want of [true, false, true]) {
        setToolEditMode(want);
        await ctx.waitFor(() => getToolEditMode() === want, `editMode=${want}`);
        await ctx.sleep(250);
      }

      // Hover across every display in the hierarchy to exercise toolbar switching.
      const objects = displayNodes()
        .map((n) => ctx.nodeObject(n.id))
        .filter((o): o is THREE.Object3D => o != null);
      for (let round = 0; round < 2; round++) {
        for (const obj of objects) {
          aim(ctx, "left", LEFT_ORIGIN, worldOf(obj).position);
          await ctx.sleep(260);
        }
      }

      // Open Display Settings on the root display and flip toggles.
      if (await openSettings(ctx)) {
        await ctx.sleep(200);
        const toggleLabel = ctx.textObject(display(ctx), "Hide when looking away");
        if (toggleLabel != null) {
          await ctx.clickObject(toggleLabel, display(ctx));
          await ctx.sleep(150);
          await ctx.clickObject(toggleLabel, display(ctx));
          await ctx.sleep(150);
        }
      }

      setToolEditMode(false);
      await ctx.waitFor(() => !getToolEditMode(), "editMode=false");
      ctx.t.parkLeftHand();
      await ctx.sleep(200);
      probe.stop();
      ctx.note(formatStats("edit-mode", probe.stats));
    },
  },
  {
    name: "child-hinge-sweep",
    run: async (ctx) => {
      const rootId = rootDisplayId();
      const childNode = displayNodes().find((n) => n.parentId === rootId);
      const childObj = childNode ? ctx.nodeObject(childNode.id) : null;
      if (childObj == null) {
        ctx.note("no hinged child display; skipping");
        return;
      }
      const { position: start, right } = worldOf(childObj);
      aim(ctx, "left", LEFT_ORIGIN, start);
      await ctx.sleep(150);
      squeeze(ctx, "left", true);
      await ctx.sleep(100);

      const probe = startFrameProbe(ctx, (frame) => {
        const t = frame / 90;
        const offset = new THREE.Vector3(0, 0, 0.14 * Math.sin(2 * Math.PI * 1.0 * t))
          .addScaledVector(right, 0.05 * Math.cos(2 * Math.PI * 1.0 * t));
        aim(ctx, "left", LEFT_ORIGIN, start.clone().add(offset));
      });
      await ctx.sleep(2000);
      probe.stop();

      squeeze(ctx, "left", false);
      ctx.t.parkLeftHand();
      await ctx.settle();
      ctx.note(formatStats("child-hinge", probe.stats));
    },
  },
  {
    name: "multiplayer-chaos",
    run: async (ctx) => {
      const { setWorldOriginFromHmdMatrix34 } = await import("../../classes/webxrShadowScene.ts");
      setWorldOriginFromHmdMatrix34([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]);
      const fake = resolveActorId(
        await PostMan.create("../../petplay/sharedSceneFakePeer.ts", import.meta.url),
      );
      const callPeer = <T>(type: string, payload: unknown = null) =>
        PostMan.PostMessage({ target: fake, type, payload }, true) as Promise<T>;
      const findRemote = (): THREE.Object3D | null => {
        let found: THREE.Object3D | null = null;
        ctx.scene().traverse((object) => {
          if (object.userData.remoteSharedDisplay) found = object;
        });
        return found;
      };

      const probe = startFrameProbe(ctx);
      try {
        await callPeer("START", {
          webxr: PostMan.defaultInstance.id,
          instanceId: "stress-shared-scene",
          receiveVideo: false,
        });
        await ctx.waitFor(() => findRemote() != null, "remote peer display mounted", 5000);

        // Start remote peer display wandering while sweeping our local laser across both local
        // displays and the moving remote display (driving shared pointer updates & pose sync).
        await callPeer("WANDER", { periodMs: 1200, radius: 0.25 }).catch(() => {});
        const root = display(ctx);
        const { position: center, right } = worldOf(root);
        for (let i = 0; i < 30; i++) {
          const angle = (i / 30) * Math.PI * 2;
          const targetObj = i % 2 === 0 ? findRemote() : null;
          if (targetObj != null) {
            aim(ctx, "left", LEFT_ORIGIN, worldOf(targetObj).position);
          } else {
            const offset = right.clone().multiplyScalar(0.15 * Math.sin(angle));
            aim(ctx, "left", LEFT_ORIGIN, center.clone().add(offset));
          }
          await ctx.sleep(60);
        }
        ctx.t.parkLeftHand();
        await ctx.sleep(200);
      } finally {
        await callPeer("STOP").catch(() => {});
        await PostMan.shutdown(fake, { reason: "stress playtest end", bestEffort: true })
          .catch(() => {});
        await ctx.settle();
      }
      probe.stop();
      ctx.note(formatStats("multiplayer", probe.stats));
    },
  },
];
