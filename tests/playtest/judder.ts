/**
 * Interactive frame-drop & judder reproduction suite.
 *
 * Exercises regular day-to-day VR actions that tend to expose JS stalls, React commit spikes,
 * uikit/Yoga layout thrashing, and GC pauses ("idle is fine, doing anything judders"):
 *
 *   1. idle-baseline         — steady-state reference
 *   2. show-hide-burst       — hiding and re-showing the window layer
 *   3. settings-open-close   — opening/closing the Settings window from the wrist menu
 *   4. keyboard-sweep-type   — sweeping laser across keyboard keys + typing a burst
 *   5. display-grab-sweep    — hovering, grabbing, and sweeping a display
 *   6. toast-storm           — pushing & dismissing a burst of notifications
 *
 * Run with:
 *   deno task playtest judder --hz=90
 *   deno task playtest judder --profile --hz=90
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { type PlaytestContext, type PlaytestStep, WRIST_MAIN } from "../../utils/playtest.ts";
import { aim, display, LEFT_ORIGIN, showWindows, squeeze, worldOf } from "./lib/steps.ts";
import { getWindowLayerVisible } from "../../classes/environment/windowLayerMode.ts";
import { getSpatialGraph } from "../../classes/environment/workspaceLayoutStore.ts";
import { toastQueue } from "../../classes/environment/toastStore.ts";
import { isSettingsWindowOpen } from "../../classes/environment/settingsWindowStore.ts";

type FrameStats = {
  frames: number;
  worstUpdateMs: number;
  updateOver4ms: number;
  updateOver8ms: number;
  intervals: number[];
  heapStartBytes: number;
  heapEndBytes: number;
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
    heapStartBytes: Deno.memoryUsage().heapUsed,
    heapEndBytes: 0,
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
      stats.heapEndBytes = Deno.memoryUsage().heapUsed;
    },
  };
}

function formatStats(label: string, s: FrameStats): string {
  const sorted = [...s.intervals].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  const over16 = s.intervals.filter((v) => v > 16.7).length;
  const over25 = s.intervals.filter((v) => v > 25).length;
  const maxInterval = sorted.at(-1) ?? 0;
  const heapKb = (s.heapEndBytes - s.heapStartBytes) / 1024;
  const kbPerFrame = s.frames > 0 ? heapKb / s.frames : 0;
  return `${label}: frames=${s.frames} updMax=${s.worstUpdateMs.toFixed(1)}ms ` +
    `(>4ms:${s.updateOver4ms} >8ms:${s.updateOver8ms}) ` +
    `dt p50=${q(0.5).toFixed(1)} p95=${q(0.95).toFixed(1)} p99=${q(0.99).toFixed(1)} ` +
    `max=${maxInterval.toFixed(1)}ms (>16.7ms:${over16} >25ms:${over25}) ` +
    `heap=${heapKb >= 0 ? "+" : ""}${heapKb.toFixed(0)}KB (${kbPerFrame.toFixed(1)}KB/f)`;
}

function keyboardObject(ctx: PlaytestContext): THREE.Object3D | null {
  const graph = getSpatialGraph();
  const node = Object.values(graph?.nodes ?? {}).find((n) => n.kind === "keyboard");
  return node ? ctx.nodeObject(node.id) : null;
}

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "idle-baseline",
    run: async (ctx) => {
      ctx.t.parkLeftHand();
      const probe = startFrameProbe(ctx);
      await ctx.sleep(2000);
      probe.stop();
      ctx.note(formatStats("idle", probe.stats));
    },
  },
  {
    name: "show-hide-burst",
    run: async (ctx) => {
      await ctx.t.faceWristMenu();
      await ctx.settle();
      const probe = startFrameProbe(ctx);
      for (const want of [false, true, false, true]) {
        await ctx.t.clickWristMenu(WRIST_MAIN.layout);
        await ctx.waitFor(() => getWindowLayerVisible() === want, `window layer visible=${want}`);
        await ctx.sleep(250);
      }
      probe.stop();
      ctx.note(formatStats("show-hide", probe.stats));
    },
  },
  {
    name: "settings-open-close",
    run: async (ctx) => {
      await ctx.t.faceWristMenu();
      await ctx.settle();
      const probe = startFrameProbe(ctx);
      for (const want of [true, false, true, false]) {
        await ctx.t.clickWristMenu(WRIST_MAIN.settings);
        await ctx.waitFor(() => isSettingsWindowOpen() === want, `settings open=${want}`);
        await ctx.sleep(300);
      }
      probe.stop();
      ctx.note(formatStats("settings", probe.stats));
    },
  },
  {
    name: "keyboard-sweep-type",
    run: async (ctx) => {
      const kb = keyboardObject(ctx);
      if (kb == null) {
        ctx.note("keyboard not present; skipping sweep");
        return;
      }
      const { position: center, right } = worldOf(kb);
      const probe = startFrameProbe(ctx, (frame) => {
        // Sweep across ~0.36 m of keys at ~1.5 Hz and tap every 12 frames.
        const t = frame / 90;
        const offset = right.clone().multiplyScalar(0.18 * Math.sin(2 * Math.PI * 1.5 * t));
        aim(ctx, "left", LEFT_ORIGIN, center.clone().add(offset));
        ctx.t.input.left.trigger = (frame % 12) < 3;
      });
      await ctx.sleep(2500);
      probe.stop();
      ctx.t.input.left.trigger = false;
      ctx.t.parkLeftHand();
      await ctx.settle();
      ctx.note(formatStats("keyboard", probe.stats));
    },
  },
  {
    name: "display-grab-sweep",
    run: async (ctx) => {
      const target = display(ctx);
      const { position: start, right } = worldOf(target);
      const up = new THREE.Vector3(0, 1, 0);
      aim(ctx, "left", LEFT_ORIGIN, start);
      await ctx.sleep(200);
      squeeze(ctx, "left", true);
      await ctx.sleep(150);
      const probe = startFrameProbe(ctx, (frame) => {
        const t = frame / 90;
        const offset = right.clone().multiplyScalar(0.16 * Math.sin(2 * Math.PI * 0.9 * t))
          .addScaledVector(up, 0.05 * Math.sin(2 * Math.PI * 1.4 * t));
        aim(ctx, "left", LEFT_ORIGIN.clone().add(offset), start.clone().add(offset));
      });
      await ctx.sleep(2500);
      probe.stop();
      aim(ctx, "left", LEFT_ORIGIN, start);
      await ctx.sleep(100);
      squeeze(ctx, "left", false);
      ctx.t.parkLeftHand();
      await ctx.settle();
      ctx.note(formatStats("grab-sweep", probe.stats));
    },
  },
  {
    name: "toast-storm",
    run: async (ctx) => {
      await ctx.t.faceWristMenu();
      await ctx.settle();
      const probe = startFrameProbe(ctx);
      for (let i = 0; i < 4; i++) {
        toastQueue.push({
          source: "PetPlay Bench",
          title: `Notification #${i + 1}`,
          content: "Checking toast mount, text measurement, and spring entrance latency.",
          tone: i === 2 ? "warning" : "info",
        });
        await ctx.sleep(220);
      }
      await ctx.sleep(400);
      while (toastQueue.visible().length > 0) {
        for (const t of toastQueue.visible()) toastQueue.dismiss(t.id);
        await ctx.sleep(120);
      }
      await ctx.sleep(200);
      probe.stop();
      ctx.note(formatStats("toast-storm", probe.stats));
    },
  },
];
