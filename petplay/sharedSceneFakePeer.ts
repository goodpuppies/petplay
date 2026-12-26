/** Explicit developer participant: supplies synthetic instance membership, never changes VRChat or SteamVR. */
import { type ActorId, actorState, PostMan, resolveActorId } from "../submodules/stageforge/mod.ts";
import {
  createOwnedDisplayDelegate,
  type DisplayContent,
  type DisplayDelegate,
  type DisplayPose,
  setLocalParticipantName,
} from "../classes/sharedScene/displayDelegate.ts";
import { RemoteDisplays } from "../classes/sharedScene/remoteDisplays.ts";
import { DisplayMedia } from "../classes/sharedScene/displayMedia.ts";
import type { InstanceObjectsUpdate } from "../classes/instanceManager.ts";
setLocalParticipantName("Synthetic participant");
let replicas: RemoteDisplays | null = null;
let stopWatching: (() => void) | null = null;
let receiveVideo = true;
const viewers = new Map<string, { delegate: string; media: DisplayMedia; error: string | null }>();
function reconcileViewers() {
  const entries = replicas?.list() ?? [];
  for (const [key, viewer] of viewers) {
    if (
      !entries.some((entry) =>
        entry.key === key && entry.display?.delegate.actorId === viewer.delegate
      )
    ) {
      viewers.delete(key);
      void viewer.media.dispose().catch(console.error);
    }
  }
  if (!receiveVideo) return;
  for (const entry of entries) {
    if (
      !entry.display || entry.display.delegate.snapshot().content?.kind !== "video" ||
      viewers.has(entry.key)
    ) continue;
    const viewer = {
      delegate: entry.display.delegate.actorId as string,
      media: new DisplayMedia(entry.display.delegate),
      error: null as string | null,
    };
    viewers.set(entry.key, viewer);
    void viewer.media.start().catch((error) => {
      viewer.error = String(error);
    });
  }
}
let webxr: ActorId | null = null;
let previousManager: ActorId | null = null;
let localManager: ActorId | null = null;
let fakeManager: ActorId | null = null;
let instanceId = "";
let delegate: DisplayDelegate | null = null;
const defaultPose: DisplayPose = {
  position: [0.8, 1.5, -1.7],
  orientation: [0, 0, 0, 1],
  scale: [1, 1, 1],
};
let initialPose = structuredClone(defaultPose);
/** Replaces the test pattern, for a screen that also has a feed (`tests/playtest/share.ts`). */
let content: DisplayContent | null = null;
/** Running WANDER loop: the fake holds its display and keeps moving it until RELEASE/STOP. */
let wander: ReturnType<typeof setInterval> | null = null;
function stopWander(): boolean {
  if (!wander) return false;
  clearInterval(wander);
  wander = null;
  delegate?.pointer(null);
  return true;
}
const state = actorState({ name: "sharedSceneFakePeer" });
const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
  PostMan.PostMessage({ target, type, payload }, true) as Promise<T>;
async function publish() {
  const next = createOwnedDisplayDelegate("fake-screen", initialPose, {
    canGrab: () => true,
    content: content ?? {
      kind: "test-pattern",
      name: "Synthetic participant",
      width: 1000,
      height: 560,
      widthMeters: 1,
      heightMeters: 0.56,
    },
  });
  await next.ready;
  const previous = delegate;
  delegate = next;
  await call(fakeManager!, "PUBLISH", {
    instanceId,
    object: { id: "fake-screen", kind: "display", delegate: next.actorId },
  });
  await previous?.dispose();
}
async function join() {
  await call(localManager!, "SET_CONTEXT", { instanceId, peers: [fakeManager] });
  await call(fakeManager!, "SET_CONTEXT", { instanceId, peers: [localManager] });
  await call(localManager!, "REFRESH");
  await call(fakeManager!, "REFRESH");
}
async function stop() {
  if (stopWander()) delegate?.endGrab();
  stopWatching?.();
  stopWatching = null;
  await Promise.all([...viewers.values()].map((viewer) => viewer.media.dispose()));
  viewers.clear();
  await replicas?.dispose();
  replicas = null;
  if (webxr && await call(webxr, "INSTANCE_MANAGER") === localManager) {
    await call(webxr, "ASSIGN_INSTANCE_MANAGER", previousManager);
  }
  await delegate?.dispose();
  delegate = null;
  for (const id of [fakeManager, localManager]) if (id) await PostMan.shutdown(id);
  fakeManager = localManager = webxr = null;
  previousManager = null;
}
new PostMan(state, {
  START: async (
    payload: {
      webxr: ActorId;
      instanceId?: string;
      pose?: DisplayPose;
      receiveVideo?: boolean;
      content?: DisplayContent;
    },
  ) => {
    if (webxr) return { instanceId, localManager, fakeManager, delegate: delegate?.actorId };
    previousManager = await call(payload.webxr, "INSTANCE_MANAGER");
    webxr = payload.webxr;
    instanceId = payload.instanceId ?? "shared-scene-local-test";
    initialPose = structuredClone(payload.pose ?? defaultPose);
    receiveVideo = payload.receiveVideo ?? true;
    content = payload.content ?? null;
    replicas = new RemoteDisplays();
    stopWatching = replicas.subscribe(reconcileViewers);
    try {
      localManager = resolveActorId(await PostMan.create("./instanceManager.ts", import.meta.url));
      fakeManager = resolveActorId(await PostMan.create("./instanceManager.ts", import.meta.url));
      await call(fakeManager, "ATTACH_CLIENT", { actorId: state.id });
      await call(webxr, "ASSIGN_INSTANCE_MANAGER", localManager);
      await join();
      await publish();
      return { instanceId, localManager, fakeManager, delegate: delegate!.actorId };
    } catch (error) {
      await stop();
      throw error;
    }
  },
  INSTANCE_OBJECTS: (
    update: InstanceObjectsUpdate,
    message: import("../submodules/stageforge/mod.ts").Message,
  ) => {
    if (message.address.fm === fakeManager) replicas?.update(update);
  },
  MOVE: async (pose: DisplayPose) => {
    const grab = await delegate!.beginGrab();
    if (!grab.ok) return grab;
    delegate!.updateGrab(pose);
    delegate!.endGrab(pose);
    return { ok: true };
  },
  HOLD: () => delegate!.beginGrab(),
  /** Hold the display and sway it around its current pose (radius metres, period seconds). */
  WANDER: async (payload: { radius?: number; period?: number } | null) => {
    if (wander) return { ok: true, already: true };
    const grab = await delegate!.beginGrab();
    if (!grab.ok) return grab;
    const center = structuredClone(delegate!.snapshot().pose);
    const radius = payload?.radius ?? 0.4;
    const period = payload?.period ?? 6;
    const started = performance.now();
    wander = setInterval(() => {
      const t = (performance.now() - started) / 1000 * 2 * Math.PI / period;
      const yaw = Math.sin(t) * 0.35;
      delegate!.updateGrab({
        position: [
          center.position[0] + Math.sin(t) * radius,
          center.position[1] + Math.sin(2 * t) * radius * 0.25,
          center.position[2] + (Math.cos(t) - 1) * radius * 0.5,
        ],
        orientation: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
        scale: center.scale,
      });
      // Its laser sweeps the panel from a hand below and in front of it (display frame).
      delegate!.pointer(
        [Math.sin(t * 1.7) * 0.35, Math.cos(t * 2.3) * 0.18, 0.015],
        [0.25, -0.35, 0.7],
      );
    }, 1000 / 30);
    return { ok: true };
  },
  RELEASE: () => {
    stopWander();
    delegate!.endGrab();
    return true;
  },
  REPLACE: async () => {
    await publish();
    return { delegate: delegate!.actorId };
  },
  LEAVE: async () => {
    await call(localManager!, "SET_CONTEXT", { instanceId, peers: [] });
    return true;
  },
  REJOIN: async () => {
    await join();
    return true;
  },
  STATUS: async () => ({
    instanceId,
    localManager,
    fakeManager,
    delegate: delegate?.actorId,
    watching: await Promise.all(
      [...viewers].map(async ([key, viewer]) => ({
        key,
        actor: viewer.media.actor,
        error: viewer.error,
        health: viewer.media.actor ? await call(viewer.media.actor, "__HEALTH__") : null,
      })),
    ),
  }),
  STOP: async () => {
    await stop();
    return true;
  },
  __SHUTDOWN__: stop,
});
