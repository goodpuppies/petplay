/**
 * Sharing a window, from both ends: the settings' Share toggle with sound off until asked for, and
 * someone else's shared screen with its volume, closed again without its sound staying on.
 *
 * Run with `deno task playtest share`. The sharer is a second displayShare in the same server,
 * whose source counts how often its sound was started; no sound or desktop is captured.
 */
import { type ActorId, PostMan, resolveActorId } from "../../submodules/stageforge/mod.ts";
import type { Object3D } from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import {
  getSpatialGraph,
  getWorkspaceLayoutSnapshot,
} from "../../classes/environment/workspaceLayoutStore.ts";
import { getSettings } from "../../classes/settings.ts";
import { flip, openSettings, rootDisplayId, showWindows, slide } from "./lib/steps.ts";

const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
  PostMan.PostMessage({ target, type, payload }, true) as Promise<T>;
const node = () =>
  getSpatialGraph()!.nodes[rootDisplayId()!] as {
    shared?: boolean;
    shareSound?: boolean;
    remoteInput?: boolean;
  };
let source: ActorId, share: ActorId, viewer: ActorId, fake: ActorId;

function sharedScreen(ctx: PlaytestContext): Object3D | null {
  let found: Object3D | null = null;
  ctx.scene().traverse((object) => {
    if (object.userData.remoteSharedDisplay && object.visible) found = object;
  });
  return found;
}

const soundStarts = async () => (await call<{ starts: number }>(source, "__HEALTH__")).starts;
const heard = async () =>
  (await call<{ sounds: Array<{ wanted: boolean }> }>(viewer, "__HEALTH__")).sounds
    .some((sound) => sound.wanted);

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "share-toggle-keeps-sound-and-control-off",
    run: async (ctx) => {
      if (getWorkspaceLayoutSnapshot().outputs.length === 0) {
        ctx.note("SKIPPED: this host lists no monitor outputs for a display to share");
        return;
      }
      if (!await openSettings(ctx)) return;
      if (!await flip(ctx, "Share with people here")) return;
      await ctx.waitFor(() => node().shared, "the toggle shares the window");
      ctx.expect(!node().shareSound && !node().remoteInput, "sound and control start off");
      if (!await flip(ctx, "PC sound")) return;
      await ctx.waitFor(() => node().shareSound, "sound is shared once asked for");
    },
  },
  {
    name: "a-shared-screen-is-a-feed-without-a-world-position",
    run: async (ctx) => {
      source = resolveActorId(
        await PostMan.create(
          "../../classes/sharedScene/sharedSound.testSource.ts",
          import.meta.url,
        ),
      );
      share = resolveActorId(
        await PostMan.create("../../petplay/displayShare.ts", import.meta.url),
      );
      viewer = resolveActorId(
        await PostMan.create("../../petplay/householdDesktops.ts", import.meta.url),
      );
      await call(share, "SETUP", { source, input: source });
      await call(share, "SETSHARED", { screens: [{ name: "DP-1", input: false, sound: true }] });
      const { token } = await call<{ token: string }>(share, "GRANTPEER", { peerKey: "me" });
      await call(viewer, "ADDPEERSOURCE", { source: share, proof: token, label: "Alice" });
      fake = resolveActorId(
        await PostMan.create("../../petplay/sharedSceneFakePeer.ts", import.meta.url),
      );
      await call(fake, "START", {
        webxr: PostMan.defaultInstance.id,
        instanceId: "playtest-share",
        receiveVideo: false,
        // To the left, clear of the viewer's own window and keyboard.
        pose: { position: [-1, 1.6, -1.2], orientation: [0, 0, 0, 1], scale: [1, 1, 1] },
        content: {
          kind: "video",
          name: "DP-1",
          width: 1920,
          height: 1080,
          widthMeters: 0.9,
          heightMeters: 0.51,
          share,
        },
      });
      await ctx.waitFor(
        () => getWorkspaceLayoutSnapshot().outputs.some((o) => /Alice/.test(JSON.stringify(o))),
        "the screen is in the list of feeds",
        12_000,
      );
      ctx.expect(sharedScreen(ctx) == null, "it is not put in front of the viewer");
      ctx.expect(!await heard() && await soundStarts() === 0, "and stays silent");
    },
  },
  {
    name: "it-appears-in-place-with-its-volume",
    run: async (ctx) => {
      const { setWorldOriginFromHmdMatrix34 } = await import("../../classes/webxrShadowScene.ts");
      setWorldOriginFromHmdMatrix34([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]);
      if (!await ctx.waitFor(() => sharedScreen(ctx), "it appears once positions are known")) {
        return;
      }
      const root = sharedScreen(ctx)!;
      if (!await ctx.waitFor(() => ctx.textObject(root, "Volume"), "it has a volume", 8000)) return;
      await ctx.waitFor(heard, "showing it holds its sound");
      if (!await slide(ctx, "Volume", 0.4, root)) return;
      await ctx.waitFor(
        () => Math.abs((getSettings().sharedSoundVolumes?.Alice ?? 1) - 0.4) < 0.06,
        "the volume is kept for that person",
      );
    },
  },
  {
    name: "closing-it-lets-go-of-the-sound",
    run: async (ctx) => {
      const root = sharedScreen(ctx);
      const close = root && ctx.textObject(root, "Close");
      if (!ctx.expect(close, "the shared screen can be closed")) return;
      await ctx.clickObject(close!, root!);
      await ctx.waitFor(() => sharedScreen(ctx) == null, "Close takes it away");
      await ctx.waitFor(async () => !await heard(), "and its sound is let go");
    },
  },
  {
    name: "a-lost-link-to-the-instance-comes-back",
    run: async (ctx) => {
      await call(fake, "STOP");
      for (const actor of [fake, viewer, share, source]) await PostMan.shutdown(actor);
      const { assignInstanceManager, instanceManagerActor } = await import(
        "../../classes/environment/remoteDisplayScene.ts"
      );
      const manager = instanceManagerActor();
      if (!ctx.expect(manager, "the scene has its instance manager")) return;
      await assignInstanceManager(null);
      // `main` checks every 15 seconds (`classes/sharingLink.ts`).
      await ctx.waitFor(
        () => instanceManagerActor() === manager,
        "it is handed over again",
        20_000,
      );
    },
  },
];
