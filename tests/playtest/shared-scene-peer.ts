/** A synthetic instance participant drives the normal manager -> replica -> rendered display path. */
import {
  type ActorId,
  actorState,
  PostMan,
  resolveActorId,
} from "../../submodules/stageforge/mod.ts";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { aim, showWindows, squeeze, worldOf } from "./lib/steps.ts";
let fake: ActorId;
const call = <T>(type: string, payload: unknown = null) =>
  PostMan.PostMessage({ target: fake, type, payload }, true) as Promise<T>;
function remote(ctx: PlaytestContext): import("three/webgpu").Object3D | null {
  let found: import("three/webgpu").Object3D | null = null;
  ctx.scene().traverse((object) => {
    if (object.userData.remoteSharedDisplay) found = object;
  });
  return found;
}
export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "fake-participant-publishes-display",
    run: async (ctx) => {
      const { setWorldOriginFromHmdMatrix34 } = await import("../../classes/webxrShadowScene.ts");
      setWorldOriginFromHmdMatrix34([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]);
      fake = resolveActorId(
        await PostMan.create("../../petplay/sharedSceneFakePeer.ts", import.meta.url),
      );
      await call("START", {
        webxr: PostMan.defaultInstance.id,
        instanceId: "playtest-shared-scene",
        receiveVideo: false,
      });
      await ctx.waitFor(() => remote(ctx), "published display is constructed automatically");
    },
  },
  {
    name: "local-instance-toggle-publishes-content",
    run: async (ctx) => {
      const { getSpatialGraph, editSpatialGraph } = await import(
        "../../classes/environment/workspaceLayoutStore.ts"
      );
      const { setSpatialNodeSharing, setSpatialRootOrigin } = await import(
        "../../classes/environment/spatialGraph.ts"
      );
      const { WORLD_ORIGIN_ID } = await import("../../classes/environment/trackedOrigins.ts");
      const { getWorkspaceLayoutSnapshot } = await import(
        "../../classes/environment/workspaceLayoutStore.ts"
      );
      if (getWorkspaceLayoutSnapshot().outputs.length === 0) {
        ctx.note("SKIPPED: this host lists no monitor outputs for a display to share");
        return;
      }
      const { sharedSceneSession, assignInstanceSource } = await import(
        "../../classes/environment/remoteDisplayScene.ts"
      );
      const { connectDisplayDelegate } = await import(
        "../../classes/sharedScene/displayDelegate.ts"
      );
      const node = Object.values(getSpatialGraph()!.nodes).find((n) =>
        n.kind === "display" && n.parentId === null
      )!;
      const previousSource = sharedSceneSession().source;
      let starts = 0;
      const source = new PostMan(actorState({ name: "instancePlaytestSource" }), {
        DESCRIBE: () => ({
          screens: [{
            name: (node as import("../../classes/environment/spatialGraph.ts").DisplaySpatialNode)
              .workspaceOutputName,
            index: 12,
          }],
        }),
        ACQUIRE_INSTANCE_FEED: (
          { request: payload }: { request: { monitor: number; share: boolean } },
        ) => {
          ctx.expect(
            payload.monitor === 12 && payload.share,
            "only the chosen monitor is captured with an Iroh share code",
          );
          starts++;
          return { code: "playtest-video-capability" };
        },
        RELEASE_INSTANCE_FEED: () => true,
      });
      await source.ready;
      assignInstanceSource(source.id);
      let replica: Awaited<ReturnType<typeof connectDisplayDelegate>> | undefined;
      try {
        const localCount = async () =>
          (await PostMan.PostMessage({
            target: sharedSceneSession().manager!,
            type: "STATUS",
            payload: null,
          }, true) as { local: unknown[] }).local.length;
        editSpatialGraph((graph) => setSpatialNodeSharing(graph, node.id, { shared: true }));
        await ctx.settle();
        ctx.expect(await localCount() === 0, "sharing alone gives a feed, no object in the world");
        // The origin is the identity here, so its transform is the same in the game world.
        editSpatialGraph((graph) =>
          setSpatialRootOrigin(graph, node.id, WORLD_ORIGIN_ID, node.localTransform)
        );
        await ctx.waitFor(
          async () => await localCount() === 1,
          "anchoring it to the game world publishes it there",
        );
        await ctx.settle();
        const view = await PostMan.PostMessage({
          target: sharedSceneSession().manager!,
          type: "STATUS",
          payload: null,
        }, true) as { local: Array<{ id: string; delegate: ActorId }> };
        const published = view.local.find((object) => object.id === node.id);
        ctx.expect(!!published, "the manager publishes the selected spatial object");
        replica = await connectDisplayDelegate(published!.delegate);
        ctx.expect(
          replica.snapshot().content?.kind === "video",
          "replica receives a video content description",
        );
        const feed = await replica.acquireContent();
        ctx.expect(
          feed.code === "playtest-video-capability" && starts === 1,
          "replica lazily acquires the selected content",
        );
        await replica.releaseContent();

        // Cutting someone off: ours leave the instance and come back as delegates they don't know.
        const { withholdOwnedDisplays } = await import(
          "../../classes/environment/remoteDisplayScene.ts"
        );
        const local = async () =>
          (await PostMan.PostMessage({
            target: sharedSceneSession().manager!,
            type: "STATUS",
            payload: null,
          }, true) as { local: Array<{ id: string; delegate: ActorId }> }).local;
        withholdOwnedDisplays(true);
        await ctx.waitFor(async () => (await local()).length === 0, "withheld displays are gone");
        withholdOwnedDisplays(false);
        await ctx.waitFor(async () => (await local()).length === 1, "and are published again");
        const again = (await local())[0]?.delegate;
        ctx.expect(again && again !== published!.delegate, "with a new delegate");
        await replica.dispose();
        replica = await connectDisplayDelegate(again!);

        // Whoever sees it can move it, and it stays there in the owner's layout.
        const before = getSpatialGraph()!.nodes[node.id].localTransform.position[1];
        const grab = await replica.beginGrab();
        ctx.expect(grab.ok, "a viewer may take hold of a shared screen");
        const pose = structuredClone(replica.snapshot().pose);
        pose.position[1] += 0.3;
        replica.updateGrab(pose);
        replica.endGrab(pose);
        await ctx.waitFor(
          () =>
            Math.abs(
              getSpatialGraph()!.nodes[node.id].localTransform.position[1] - before - 0.3,
            ) < 1e-3,
          "a viewer's move is kept in the owner's layout",
        );
      } finally {
        await replica?.dispose();
        editSpatialGraph((graph) =>
          setSpatialRootOrigin(graph, node.id, node.originId, node.localTransform)
        );
        await ctx.settle();
        editSpatialGraph((graph) => setSpatialNodeSharing(graph, node.id, { shared: false }));
        await ctx.settle();
        assignInstanceSource(previousSource);
        await source.dispose();
      }
      const view = await PostMan.PostMessage({
        target: sharedSceneSession().manager!,
        type: "STATUS",
        payload: null,
      }, true) as { local: unknown[] };
      ctx.expect(view.local.length === 0, "disabling sharing withdraws the object");
    },
  },
  {
    name: "remote-movement-is-rendered",
    run: async (ctx) => {
      await call("MOVE", {
        position: [0.9, 2.3, -1.8],
        orientation: [0, 0, 0, 1],
        scale: [1, 1, 1],
      });
      await ctx.waitFor(
        () => Math.abs(remote(ctx)!.position.y - 2.3) < 1e-5,
        "fake participant movement reaches the rendered replica",
      );
    },
  },
  {
    name: "competing-grab-shows-lock",
    run: async (ctx) => {
      const held = await call<{ ok: boolean }>("HOLD");
      ctx.expect(held.ok, "fake participant acquires the grab first");
      const target = remote(ctx)!;
      const before = target.position.clone();
      const point = worldOf(target).position;
      // Approach from in front of the panel, clear of the local wrist menu.
      aim(ctx, "left", point.clone().add({ x: 0, y: 0, z: 1 }), point);
      await ctx.settle();
      squeeze(ctx, "left", true);
      await ctx.waitFor(
        () => remote(ctx)?.userData.sharedSceneInteraction === "locked",
        "local grab is denied and shows lock feedback",
      );
      ctx.expect(
        target.position.distanceTo(before) < 1e-5,
        "denied grab does not move the shared display",
      );
      squeeze(ctx, "left", false);
      await ctx.settle();
      ctx.t.parkLeftHand();
      await call("RELEASE");
    },
  },
  {
    name: "granted-grab-moves-and-releases",
    run: async (ctx) => {
      const target = remote(ctx)!;
      const point = worldOf(target).position;
      const origin = point.clone().add({ x: 0, y: 0, z: 1 });
      aim(ctx, "left", origin, point);
      await ctx.settle();
      squeeze(ctx, "left", true);
      await ctx.waitFor(
        () => remote(ctx)?.userData.sharedSceneInteraction === "grabbed",
        "local grab receives the authoritative grant",
      );
      const movedPoint = point.clone().add({ x: -0.25, y: 0, z: 0 });
      aim(ctx, "left", origin.clone().add({ x: -0.25, y: 0, z: 0 }), movedPoint);
      await ctx.waitFor(() => target.position.x < 0.75, "granted movement reaches the display");
      squeeze(ctx, "left", false);
      await ctx.settle();
      const status = await call<{ delegate: ActorId }>("STATUS");
      const accepted = await PostMan.PostMessage({
        target: status.delegate,
        type: "DESCRIBE",
        payload: null,
      }, true) as import("../../classes/sharedScene/displayDelegate.ts").DisplaySnapshot;
      ctx.expect(accepted.grab === null, "release reaches the owner");
      ctx.expect(
        Math.abs(accepted.pose.position[0] - target.position.x) < 1e-5,
        "owner accepts the displayed movement",
      );
      ctx.t.parkLeftHand();
    },
  },
  {
    name: "world-origin-movement-preserves-authority",
    run: async (ctx) => {
      const { setWorldOriginFromHmdMatrix34 } = await import("../../classes/webxrShadowScene.ts");
      const { readWorldPose, poseMatrix } = await import("../../classes/sharedScene/worldPose.ts");
      const { Matrix4 } = await import("three/webgpu");
      const target = remote(ctx)!;
      const before = readWorldPose(target, new Matrix4());
      // A different tracking origin, yaw and avatar scale must affect presentation only.
      const c = Math.cos(0.4) * 1.5, s = Math.sin(0.4) * 1.5;
      setWorldOriginFromHmdMatrix34([[c, 0, s, 0.2], [0, 1.5, 0, 0.1], [-s, 0, c, -0.3]]);
      await ctx.settle();
      const origin = new Matrix4().set(c, 0, s, 0.2, 0, 1.5, 0, 0.1, -s, 0, c, -0.3, 0, 0, 0, 1);
      const after = poseMatrix(readWorldPose(target, origin));
      ctx.expect(
        poseMatrix(before).elements.every((v, i) => Math.abs(v - after.elements[i]) < 1e-5),
        "world pose stays invariant when the viewer origin moves",
      );
      setWorldOriginFromHmdMatrix34([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]);
      await ctx.settle();
    },
  },
  {
    name: "delegate-replacement-reconnects",
    run: async (ctx) => {
      const previous = remote(ctx)!.userData.sharedSceneDelegate;
      await call("REPLACE");
      await ctx.waitFor(
        () => remote(ctx) != null && remote(ctx)!.userData.sharedSceneDelegate !== previous,
        "same object reconnects to its new owner delegate",
      );
    },
  },
  {
    name: "leave-and-rejoin-reconcile",
    run: async (ctx) => {
      await call("LEAVE");
      await ctx.waitFor(() => remote(ctx) === null, "participant departure removes its display");
      await call("REJOIN");
      await ctx.waitFor(() => remote(ctx), "rejoining constructs the current display");
    },
  },
  {
    name: "stop-cleans-up-session",
    run: async (ctx) => {
      await call("STOP");
      await ctx.waitFor(
        () => remote(ctx) === null,
        "stopping the fake participant removes its display",
      );
      await PostMan.shutdown(fake);
    },
  },
];
