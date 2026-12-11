/**
 * Toasts playtest: desktop notifications and external overlay senders show as cards stacked
 * upward above the wrist panel (`WristToastStack`), updates replace rather than stack, a burst
 * queues past `MAX_VISIBLE_TOASTS`, long text wraps inside the card, the stack rides with the
 * wrist, and a laser passes through it to the window behind.
 *
 * Desktop notifications go straight into the sink with a `busctl monitor` line, so nothing is
 * sent on the real session bus. The external UDP step sends to localhost only when this server holds the
 * external notification ports (it skips if another PetPlay already had them).
 *
 * Run with `deno task playtest toasts`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { dirname, join } from "@std/path";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { MAX_VISIBLE_TOASTS, toastQueue } from "../../classes/environment/toastStore.ts";
import { SHELL_SIZE } from "../../classes/environment/ui/tokens.ts";
import {
  createNotificationSink,
  parseNotifyLine,
} from "../../classes/environment/desktopNotifications.ts";
import { EXTERNAL_NOTIFY_UDP_PORT } from "../../classes/environment/externalNotificationReceiver.ts";
import {
  closeSettingsWindow,
  display,
  laserDrag,
  openSettingsWindow,
  rootDisplayId,
  settingsControl,
  settingsSlide,
  showWindows,
  toolbarOf,
  worldOf,
} from "./lib/steps.ts";
import { getSetting, setSetting } from "../../classes/settings.ts";

/** One `Notify` call as `busctl monitor --json=short` prints it. */
function notifyLine(app: string, summary: string, body: string, replacesId = 0): string {
  return JSON.stringify({
    member: "Notify",
    payload: {
      data: [app, replacesId, "", summary, body, [], { urgency: { type: "y", data: 1 } }, 6000],
    },
  });
}

/** The sink is kept across steps, so its replace bookkeeping carries over like the real one. */
function sink(ctx: PlaytestContext) {
  return (ctx.memo.sink ??= createNotificationSink(undefined, undefined, () => true)) as ReturnType<
    typeof createNotificationSink
  >;
}

function notify(ctx: PlaytestContext, app: string, summary: string, body: string, replaces = 0) {
  const notification = parseNotifyLine(notifyLine(app, summary, body, replaces));
  if (!ctx.expect(notification, `"${summary}" parses as a notification`)) return;
  sink(ctx)(notification!);
}

/** Dismissing a visible toast promotes a waiting one, so keep going until both are empty. */
function clearToasts() {
  while (toastQueue.visible().length > 0) {
    for (const toast of toastQueue.visible()) toastQueue.dismiss(toast.id);
  }
}

function overlay(ctx: PlaytestContext): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  ctx.scene().traverse((object) => {
    if (found == null && object.userData?.toastOverlay) found = object;
  });
  return found;
}

function overlayText(ctx: PlaytestContext, text: string): THREE.Object3D | null {
  const root = overlay(ctx);
  return root == null ? null : ctx.textObject(root, text);
}

/** World bounds of an object's meshes. */
function bounds(object: THREE.Object3D): THREE.Box3 {
  object.updateWorldMatrix(true, true);
  return new THREE.Box3().setFromObject(object);
}

function wristMenu(ctx: PlaytestContext): THREE.Object3D | null {
  let menu: THREE.Object3D | null = null;
  ctx.scene().traverse((object) => {
    if (menu == null && object.userData?.wristMenuActor !== undefined) menu = object.parent;
  });
  return menu;
}

/** Where the stack's bottom sits relative to the wrist panel's centre, in world space. */
function stackOffset(ctx: PlaytestContext): THREE.Vector3 | null {
  const root = overlay(ctx);
  const menu = wristMenu(ctx);
  if (root == null || menu == null) return null;
  return worldOf(root).position.sub(worldOf(menu).position);
}

/** Settings → Notifications: the time slider sets how long toasts stay, SEND shows a sample. */
const notificationsPage: PlaytestStep = {
  name: "notifications-page",
  run: async (ctx) => {
    const before = getSetting("toastSeconds");
    try {
      if (!await openSettingsWindow(ctx, "Notifications", "Notification Time")) return;
      setSetting("toastSeconds", 20);
      await ctx.settle();
      // Notches 3, 5, 8, 10, 15, 20, 30, 45, 60 s: 30 s is the 7th of 9, 20 s the 6th.
      if (!await settingsSlide(ctx, "Notification Time", 6 / 8)) return;
      if (!await ctx.waitFor(() => getSetting("toastSeconds") === 30, "the slider sets 30 s")) {
        return;
      }
      if (!await settingsSlide(ctx, "Notification Time", 5 / 8)) return;
      if (!await ctx.waitFor(() => getSetting("toastSeconds") === 20, "and back to 20 s")) {
        return;
      }
      clearToasts();
      if (!await settingsControl(ctx, "Test Notification", "SEND")) return;
      if (
        !await ctx.waitFor(
          () => overlayText(ctx, "Test notification"),
          "SEND shows a sample toast on the wrist",
        )
      ) return;
      const sample = toastQueue.visible().find((t) => t.title === "Test notification");
      ctx.expect(sample?.timeoutMs === 20000, "the sample stays the user's 20 s");
      // A sender asking for 2 s still gets the user's time; one asking for longer keeps it.
      clearToasts();
      const short = toastQueue.push({ title: "Short", timeoutMs: 2000 });
      const long = toastQueue.push({ title: "Long", timeoutMs: 45000 });
      ctx.expect(short.timeoutMs === 20000, "a 2 s sender toast stays the user's 20 s");
      ctx.expect(long.timeoutMs === 45000, "a 45 s sender toast keeps its 45 s");
      clearToasts();
    } finally {
      setSetting("toastSeconds", before);
      await closeSettingsWindow(ctx);
    }
  },
};

export const steps: PlaytestStep[] = [
  showWindows,
  notificationsPage,
  {
    name: "desktop-notification",
    run: async (ctx) => {
      await ctx.t.faceWristMenu();
      clearToasts();
      notify(ctx, "Firefox", "Download finished", "petplay-2.0.tar.gz");
      await ctx.waitFor(
        () => overlayText(ctx, "Download finished"),
        "a desktop notification shows as a toast with its summary",
      );
      ctx.expect(overlayText(ctx, "petplay-2.0.tar.gz"), "the toast shows the body");
      ctx.expect(overlayText(ctx, "Firefox"), "the toast shows the sending app");
      const offset = stackOffset(ctx);
      if (ctx.expect(offset, "the toast stack and the wrist menu are in the scene")) {
        ctx.note(
          `stack offset from the wrist ${offset!.toArray().map((v) => v.toFixed(3)).join(", ")}`,
        );
        ctx.expect(offset!.y > 0.02, "the toast sits above the wrist panel");
        ctx.expect(
          Math.hypot(offset!.x, offset!.z) < 0.1,
          "and over it, not off to one side",
        );
      }
    },
  },
  {
    name: "update-replaces",
    run: async (ctx) => {
      notify(ctx, "Steam", "Updating", "10%");
      await ctx.waitFor(() => overlayText(ctx, "10%"), "the first progress toast shows");
      notify(ctx, "Steam", "Updating", "60%", 7);
      await ctx.waitFor(() => overlayText(ctx, "60%"), "the progress update shows");
      await ctx.waitFor(
        () => overlayText(ctx, "10%") == null,
        "the update replaces the old toast instead of stacking under it",
      );
    },
  },
  {
    name: "burst-queues",
    run: async (ctx) => {
      clearToasts();
      await ctx.settle();
      const burst = MAX_VISIBLE_TOASTS + 2;
      for (let i = 1; i <= burst; i++) notify(ctx, "Chat", `Message ${i}`, "");
      await ctx.waitFor(
        () => overlayText(ctx, `Message ${MAX_VISIBLE_TOASTS}`),
        `the first ${MAX_VISIBLE_TOASTS} of a burst show`,
      );
      ctx.expect(
        toastQueue.visible().length === MAX_VISIBLE_TOASTS && toastQueue.pending() === 2,
        `${MAX_VISIBLE_TOASTS} show and two wait (${toastQueue.visible().length} shown, ${toastQueue.pending()} waiting)`,
      );
      // The list grows upward from the wrist: the oldest card at the bottom, without overlaps.
      const cards = [1, 2, 3].map((i) => overlayText(ctx, `Message ${i}`));
      if (ctx.expect(cards.every((card) => card != null), "the first three cards are drawn")) {
        const ys = cards.map((card) => worldOf(card!).position.y);
        ctx.note(`card title heights ${ys.map((y) => y.toFixed(3)).join(", ")}`);
        ctx.expect(ys[0] < ys[1] && ys[1] < ys[2], "newer cards stack above older ones");
        ctx.expect(
          ys[1] - ys[0] > 0.01 && ys[2] - ys[1] > 0.01,
          "the cards are spaced apart, not drawn over each other",
        );
      }
      toastQueue.dismiss(toastQueue.visible()[0].id);
      await ctx.waitFor(
        () => overlayText(ctx, `Message ${MAX_VISIBLE_TOASTS + 1}`),
        "dismissing one lets the next waiting toast in",
      );
    },
  },
  {
    name: "long-text-wraps",
    run: async (ctx) => {
      clearToasts();
      await ctx.settle();
      const body = "The quick brown fox jumps over the lazy dog. ".repeat(6).trim();
      notify(ctx, "Mail", "A long message", body);
      await ctx.waitFor(() => overlayText(ctx, "A long message"), "the long toast shows");
      // The body is wrapped into lines, so its text node holds newlines once measuring is done.
      const wrapped = () => {
        let found: THREE.Object3D | null = null;
        overlay(ctx)?.traverse((object) => {
          const text = object.userData?.raythreeUiText?.text;
          if (typeof text === "string" && text.startsWith("The quick") && text.includes("\n")) {
            found = object;
          }
        });
        return found as THREE.Object3D | null;
      };
      await ctx.waitFor(wrapped, "the long body is broken onto several lines");
      const title = overlayText(ctx, "A long message");
      const text = wrapped();
      if (title != null && text != null) {
        const textBox = bounds(text);
        const width = textBox.max.x - textBox.min.x;
        ctx.note(
          `body ${width.toFixed(3)} m wide, ${
            text.userData.raythreeUiText.text.split("\n").length
          } lines`,
        );
        // The card is SHELL_SIZE uikit px wide (1 mm each, before the wrist's scale).
        const card = SHELL_SIZE * 0.001 * worldOf(overlay(ctx)!).scale.x;
        ctx.note(`card ${card.toFixed(3)} m wide`);
        ctx.expect(
          width > 0 && width < card,
          `the wrapped body stays inside the card's width (${width.toFixed(3)} of ${
            card.toFixed(3)
          } m)`,
        );
        // Box3 heights of scaled text meshes are unreliable; compare where each text is anchored.
        const titleY = worldOf(title).position.y;
        const bodyY = worldOf(text).position.y;
        ctx.note(`title at y ${titleY.toFixed(3)}, body at y ${bodyY.toFixed(3)}`);
        ctx.expect(bodyY < titleY, "the body sits under the title");
      }
    },
  },
  {
    name: "follows-wrist",
    run: async (ctx) => {
      clearToasts();
      await ctx.t.faceWristMenu();
      notify(ctx, "Calendar", "Standup in 5 minutes", "");
      await ctx.waitFor(() => overlayText(ctx, "Standup in 5 minutes"), "the toast shows");
      const before = stackOffset(ctx);
      const right = ctx.t.input.right;
      const [x, y, z] = right.position;
      try {
        // Move the wrist 20 cm sideways: the stack keeps its place above it.
        right.position = [x + 0.2, y, z];
        await ctx.settle();
        await ctx.waitFor(() => {
          const after = stackOffset(ctx);
          return before != null && after != null && after.distanceTo(before) < 0.01;
        }, "the toast stack rides with the wrist");
        ctx.expect(
          overlay(ctx) != null && worldOf(overlay(ctx)!).position.x > 0.15,
          "and so moves with it",
        );
      } finally {
        right.position = [x, y, z];
        await ctx.settle();
      }
    },
  },
  {
    name: "laser-passes-through",
    run: async (ctx) => {
      clearToasts();
      await ctx.settle();
      notify(ctx, "Chat", "Over the window", "");
      await ctx.waitFor(() => overlayText(ctx, "Over the window"), "the toast shows");
      const id = rootDisplayId();
      const before = worldOf(display(ctx)).position;
      // Aim through the toast at the window behind it, and grab: the window must move.
      const moved = await laserDrag(ctx, 0.1);
      ctx.note(`window moved ${moved.toFixed(3)} m with a toast up (${id})`);
      ctx.expect(moved > 0.05, "a laser grab through the toast still reaches the window");
      ctx.expect(toolbarOf(display(ctx)) != null, "the window behind the toast is selected");
      ctx.memo.windowBefore = before.toArray();
    },
  },
  {
    name: "external-udp",
    run: async (ctx) => {
      // Only send when this server owns the port: otherwise it would reach another PetPlay.
      const settingsPath = Deno.env.get("PETPLAY_SETTINGS_PATH");
      const log = settingsPath == null
        ? ""
        : await Deno.readTextFile(join(dirname(settingsPath), "server.log")).catch(() => "");
      if (settingsPath == null || log.includes(`UDP ${EXTERNAL_NOTIFY_UDP_PORT} unavailable`)) {
        ctx.note("skipped: another process holds the external notification port");
        return;
      }
      clearToasts();
      await ctx.settle();
      const socket = Deno.listenDatagram({ transport: "udp", hostname: "127.0.0.1", port: 0 });
      const datagram = JSON.stringify({
        messageType: 1,
        title: "Heart rate",
        content: "92 bpm",
        timeout: 5,
        sourceApp: "HRM",
        icon: "warning",
      });
      await socket.send(new TextEncoder().encode(datagram), {
        transport: "udp",
        hostname: "127.0.0.1",
        port: EXTERNAL_NOTIFY_UDP_PORT,
      });
      socket.close();
      await ctx.waitFor(
        () => overlayText(ctx, "Heart rate"),
        "an external datagram shows as a toast",
      );
      ctx.expect(overlayText(ctx, "HRM"), "the external toast shows its sourceApp");
      ctx.expect(
        toastQueue.visible().some((toast) =>
          toast.title === "Heart rate" && toast.tone === "warning"
        ),
        'the "warning" icon gives a warning toast',
      );
    },
  },
];
