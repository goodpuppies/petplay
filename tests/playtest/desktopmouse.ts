/**
 * Desktop-mouse playtest: the 2D lab's mouse, which casts from the SteamVR eye cameras into the
 * scene (`createSteamVrRemotePointer`), the same messages the browser's 2D controller sends.
 *
 * - Alt + left-drag on a window's picture moves the window;
 * - scrolling during that drag pushes the window away, with the cursor still on the picture;
 * - scrolling without Alt goes to the desktop and leaves the window where it is.
 *
 * Run with `deno task playtest desktopmouse`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import {
  createSteamVrRemotePointer,
  type StereoInputContext,
} from "../../classes/steamVrRemotePointer.ts";
import type { DesktopPointerMessage } from "../../classes/desktopRemotePointer.ts";
import { display, showWindows, worldOf } from "./lib/steps.ts";

type Mouse = {
  send: (
    type: DesktopPointerMessage["type"],
    at: THREE.Vector3,
    extra?: Partial<DesktopPointerMessage>,
  ) => void;
  destroy: () => void;
};

function stereoContext(ctx: PlaytestContext): StereoInputContext {
  return (ctx.host as unknown as { getRaythreeSceneContext(): StereoInputContext })
    .getRaythreeSceneContext();
}

/** A 2D-lab mouse on the left eye's half of the stereo view. */
function mouse(ctx: PlaytestContext): Mouse {
  const pointer = createSteamVrRemotePointer(() => stereoContext(ctx));
  let sequence = 0;
  let buttons = 0;
  return {
    send: (type, at, extra = {}) => {
      const camera = stereoContext(ctx).leftCamera;
      camera.updateMatrixWorld(true);
      const ndc = at.clone().project(camera);
      // The left eye is the left half of the viewport, y down.
      const x = (ndc.x + 1) / 4;
      const y = (1 - ndc.y) / 2;
      if (type === "pointerdown") buttons = 1;
      if (type === "pointerup") buttons = 0;
      pointer.receive(
        {
          version: 1,
          viewport: "steamvr-stereo",
          sequence: ++sequence,
          type,
          pointerId: 1,
          pointerType: "mouse",
          x,
          y,
          button: type === "pointermove" || type === "wheel" ? -1 : 0,
          buttons,
          ...extra,
        } satisfies DesktopPointerMessage,
      );
    },
    destroy: () => pointer.destroy(),
  };
}

const headPosition = (ctx: PlaytestContext) => {
  const { position } = (ctx.host as unknown as {
    xrDevice: { position: { x: number; y: number; z: number } };
  }).xrDevice;
  return new THREE.Vector3(position.x, position.y, position.z);
};

/** A point on the display's picture, `dx` m right of its centre. */
function onPicture(ctx: PlaytestContext, dx = 0) {
  const { position, quaternion } = worldOf(display(ctx));
  return position.clone().add(new THREE.Vector3(dx, 0, 0).applyQuaternion(quaternion));
}

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "alt-drag-moves",
    run: async (ctx) => {
      const m = mouse(ctx);
      try {
        const before = worldOf(display(ctx)).position;
        m.send("pointermove", onPicture(ctx));
        await ctx.frames(4);
        m.send("pointerdown", onPicture(ctx), { altKey: true });
        await ctx.frames(4);
        const target = onPicture(ctx, 0.2);
        for (let i = 1; i <= 10; i++) {
          m.send("pointermove", onPicture(ctx).lerp(target, i / 10), { altKey: true });
          await ctx.frames(2);
        }
        m.send("pointerup", target, { altKey: true });
        await ctx.frames(8);
        const moved = worldOf(display(ctx)).position.distanceTo(before);
        ctx.note(`moved ${(moved * 100).toFixed(1)} cm`);
        ctx.expect(moved > 0.05, `Alt + drag moves the window (${(moved * 100).toFixed(1)} cm)`);
      } finally {
        m.destroy();
      }
    },
  },
  {
    name: "alt-drag-scroll-pushes",
    run: async (ctx) => {
      const m = mouse(ctx);
      try {
        const distance = () => worldOf(display(ctx)).position.distanceTo(headPosition(ctx));
        m.send("pointermove", onPicture(ctx));
        await ctx.frames(4);
        m.send("pointerdown", onPicture(ctx), { altKey: true });
        await ctx.frames(4);
        const before = distance();
        // Scroll up three notches with the cursor on the picture, Alt still held.
        for (let i = 0; i < 3; i++) {
          m.send("wheel", onPicture(ctx), { altKey: true, deltaY: -100 });
          await ctx.frames(2);
        }
        await ctx.frames(8);
        const after = distance();
        m.send("pointerup", onPicture(ctx), { altKey: true });
        await ctx.frames(8);
        ctx.note(`distance ${(before * 100).toFixed(0)} -> ${(after * 100).toFixed(0)} cm`);
        ctx.expect(
          after - before > 0.1,
          `scrolling during an Alt-drag pushes the window (${
            ((after - before) * 100).toFixed(1)
          } cm)`,
        );
      } finally {
        m.destroy();
      }
    },
  },
  {
    name: "plain-scroll-leaves-window",
    run: async (ctx) => {
      const m = mouse(ctx);
      try {
        const before = worldOf(display(ctx)).position;
        m.send("pointermove", onPicture(ctx));
        await ctx.frames(4);
        for (let i = 0; i < 3; i++) {
          m.send("wheel", onPicture(ctx), { deltaY: -100 });
          await ctx.frames(2);
        }
        await ctx.frames(8);
        const moved = worldOf(display(ctx)).position.distanceTo(before);
        ctx.expect(
          moved < 0.005,
          `a plain scroll leaves the window (${(moved * 100).toFixed(1)} cm)`,
        );
      } finally {
        m.destroy();
      }
    },
  },
];
