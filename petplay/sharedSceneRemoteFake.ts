/**
 * Synthetic participant on another machine (`utils/shared-scene-remote-hub.ts`): owns one shared
 * test-pattern display, published through its hub's instance manager, and can hold, move and
 * point at it like a person would. Also builds replicas of the displays it is shown, so their
 * delegates see a real remote subscriber. Never touches VRChat or SteamVR.
 */
import { type ActorId, actorState, PostMan } from "../submodules/stageforge/mod.ts";
import {
  createOwnedDisplayDelegate,
  type DisplayDelegate,
  type DisplayPose,
  setLocalParticipantName,
} from "../classes/sharedScene/displayDelegate.ts";
import type { InstanceObjectsUpdate } from "../classes/instanceManager.ts";
import { RemoteDisplays } from "../classes/sharedScene/remoteDisplays.ts";

let manager: ActorId | null = null;
let delegate: DisplayDelegate | null = null;
let wander: ReturnType<typeof setInterval> | null = null;
const replicas = new RemoteDisplays();
const state = actorState({ name: "sharedSceneRemoteFake" });
const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
  PostMan.PostMessage({ target, type, payload }, true) as Promise<T>;

function stopWander(): boolean {
  if (!wander) return false;
  clearInterval(wander);
  wander = null;
  delegate?.pointer(null);
  return true;
}

async function instanceId(): Promise<string> {
  return (await call<{ instanceId: string }>(manager!, "STATUS")).instanceId;
}

new PostMan(state, {
  CONFIGURE: (payload: { manager: ActorId; name?: string }) => {
    manager = payload.manager;
    setLocalParticipantName(payload.name ?? `${Deno.hostname()} (fake)`);
    return true;
  },
  INSTANCE_OBJECTS: (update: InstanceObjectsUpdate) => {
    replicas.update(update);
  },
  /** Publish (or replace) the display at `pose` (worldRH). */
  START: async (payload: { pose: DisplayPose }) => {
    stopWander();
    const previous = delegate;
    delegate = createOwnedDisplayDelegate("remote-fake-screen", payload.pose, {
      canGrab: () => true,
      content: {
        kind: "test-pattern",
        name: `Remote participant (${Deno.hostname()})`,
        width: 1000,
        height: 560,
        widthMeters: 1,
        heightMeters: 0.56,
      },
    });
    await delegate.ready;
    await call(manager!, "PUBLISH", {
      instanceId: await instanceId(),
      object: { id: "remote-fake-screen", kind: "display", delegate: delegate.actorId },
    });
    await previous?.dispose();
    return { delegate: delegate.actorId };
  },
  WANDER: async (payload: { radius?: number; period?: number } | null) => {
    if (!delegate) throw new Error("START first");
    if (wander) return { ok: true, already: true };
    const grab = await delegate.beginGrab();
    if (!grab.ok) return grab;
    const center = structuredClone(delegate.snapshot().pose);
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
      delegate!.pointer(
        [Math.sin(t * 1.7) * 0.35, Math.cos(t * 2.3) * 0.18, 0.015],
        [0.25, -0.35, 0.7],
      );
    }, 1000 / 30);
    return { ok: true };
  },
  HOLD: () => delegate!.beginGrab(),
  RELEASE: () => {
    stopWander();
    delegate?.endGrab();
    return true;
  },
  STATUS: async () => ({
    delegate: delegate?.actorId ?? null,
    snapshot: delegate?.snapshot() ?? null,
    wandering: wander != null,
    sees: replicas.list().map((entry) => ({
      key: entry.key,
      name: entry.display?.delegate.snapshot().content?.name ?? null,
      error: entry.error,
    })),
    manager: manager ? await call(manager, "STATUS").catch((e) => String(e)) : null,
  }),
  UNPUBLISH: async () => {
    stopWander();
    if (!delegate) return false;
    await call(manager!, "UNPUBLISH", { instanceId: await instanceId(), id: "remote-fake-screen" });
    await delegate.dispose();
    delegate = null;
    return true;
  },
  __SHUTDOWN__: async () => {
    stopWander();
    await replicas.dispose();
    await delegate?.dispose();
  },
});
