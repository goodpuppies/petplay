/**
 * What is in front takes the laser: a mod's window and PetPlay's own over the keyboard, and the
 * exception, a display over the keyboard (`classes/environment/pointerSurfaces.ts`).
 *
 * The windows are opened as a user has them and then put between the hand and a key, and behind it.
 *
 * Run with `deno task playtest front-window`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { deliverModMessage, hasModListener } from "../../classes/mods/modMessages.ts";
import { setSettingsWindowOpen } from "../../classes/environment/settingsWindowStore.ts";
import { onKeyboardEvent } from "../../classes/environment/keyboard/keyEvents.ts";
import { sceneOverlays } from "../../classes/mods/contributions.ts";
import { PictureWindows, type ShownPicture } from "../../mods/utilities/hands-frame/pictureWindows.tsx";
import { PICTURES_CHANNEL } from "../../mods/utilities/hands-frame/frame.ts";
import { display, laserClick, showWindows, worldOf } from "./lib/steps.ts";

const PICTURE = new URL("../../resources/", import.meta.url).pathname + "PetPlay.png";

function find(ctx: PlaytestContext, key: string): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  ctx.scene().traverse((object) => {
    if (!found && object.userData?.[key] !== undefined) found = object;
  });
  return found;
}

/** Puts `object`, which nothing else moves, at a world pose. */
function put(object: THREE.Object3D, position: THREE.Vector3, quaternion: THREE.Quaternion) {
  const parent = object.parent!;
  parent.updateWorldMatrix(true, false);
  parent.worldToLocal(object.position.copy(position));
  object.quaternion.copy(parent.getWorldQuaternion(new THREE.Quaternion()).invert())
    .multiply(quaternion);
  object.updateMatrixWorld(true);
}

/** Whether a click on the `h` key, straight on from 0.6 m, types. */
async function types(ctx: PlaytestContext): Promise<boolean> {
  const { keyboard, key } = keyOf(ctx);
  let typed = 0;
  const stop = onKeyboardEvent((event) => {
    if (event.kind === "key") typed++;
  });
  try {
    await ctx.clickObject(key, keyboard);
  } finally {
    stop();
  }
  return typed > 0;
}

function keyOf(ctx: PlaytestContext) {
  const keyboard = ctx.nodeObject("keyboard");
  const key = keyboard && (ctx.textObject(keyboard, "h") ?? ctx.textObject(keyboard, "H"));
  if (!keyboard || !key) throw new Error("the keyboard has no h key");
  return { keyboard, key };
}

/** `distance` metres in front of the key, facing the hand. */
function beforeKey(ctx: PlaytestContext, distance: number) {
  const { keyboard, key } = keyOf(ctx);
  const { quaternion } = worldOf(keyboard);
  const position = new THREE.Vector3(0, 0, distance).applyQuaternion(quaternion)
    .add(worldOf(key).position);
  return { position, quaternion };
}

async function inFrontAndBehind(ctx: PlaytestContext, object: THREE.Object3D, name: string) {
  const at = async (distance: number) => {
    const { position, quaternion } = beforeKey(ctx, distance);
    put(object, position, quaternion);
    await ctx.settle();
    return await types(ctx);
  };
  ctx.expect(!await at(0.15), `${name} in front of the keyboard keeps the click from the key`);
  ctx.expect(await at(-0.15), `the key types with ${name} behind the keyboard`);
}

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "nothing-in-front",
    run: async (ctx) => {
      ctx.expect(await types(ctx), "the key types");
    },
  },
  {
    name: "picture",
    run: async (ctx) => {
      const { position, quaternion } = beforeKey(ctx, 0.15);
      const picture: ShownPicture = {
        id: 9001,
        taken: performance.now(),
        path: PICTURE,
        width: 512,
        height: 512,
        place: {
          position: position.toArray(),
          quaternion: quaternion.toArray(),
          distance: 0.6,
          width: 0.3,
          height: 0.3,
        },
      };
      // The mod is off on a test server; its windows are all that is needed here.
      const removePictures = sceneOverlays.set({ id: "front-window-test", Component: PictureWindows });
      await ctx.waitFor(() => hasModListener(PICTURES_CHANNEL), "the picture windows mount");
      deliverModMessage({ channel: PICTURES_CHANNEL, data: { kind: "picture", picture } });
      await ctx.waitFor(() => find(ctx, "handsFramePicture"), "the picture's window opens");
      const window = find(ctx, "handsFramePicture");
      if (window) await inFrontAndBehind(ctx, window, "a picture");
      removePictures();
      await ctx.settle();
    },
  },
  {
    name: "settings",
    run: async (ctx) => {
      setSettingsWindowOpen(true);
      await ctx.waitFor(() => find(ctx, "settingsWindowOverlay")?.visible, "Settings opens");
      const window = find(ctx, "settingsWindowOverlay");
      if (window) await inFrontAndBehind(ctx, window, "Settings");
      setSettingsWindowOpen(false);
      await ctx.settle();
    },
  },
  {
    name: "display",
    run: async (ctx) => {
      // The keyboard hangs from its display and moves with it, so the hand goes to where the
      // display is between it and the key.
      const { key } = keyOf(ctx);
      const target = worldOf(key).position;
      const { position, quaternion } = worldOf(display(ctx));
      const down = new THREE.Vector3(0, -0.1, 0).applyQuaternion(quaternion);
      const through = position.add(down);
      const from = through.clone().sub(target).setLength(0.4).add(through);
      let typed = 0;
      const stop = onKeyboardEvent((event) => {
        if (event.kind === "key") typed++;
      });
      try {
        await laserClick(ctx, target, "left", from);
      } finally {
        stop();
      }
      ctx.expect(typed > 0, "a key behind the display types");
    },
  },
];
