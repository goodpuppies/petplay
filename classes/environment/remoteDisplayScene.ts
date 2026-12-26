/** Local webxr attachment point for instance-manager updates. */
import { type ActorId, PostMan } from "../../submodules/stageforge/mod.ts";
import type { InstanceObjectsUpdate } from "../instanceManager.ts";
import { RemoteDisplays } from "../sharedScene/remoteDisplays.ts";
let manager: ActorId | null = null;
let displays = new RemoteDisplays();
const listeners = new Set<() => void>();
let unsubscribe = displays.subscribe(() => {
  for (const listener of listeners) listener();
});
export const subscribeRemoteDisplayScene = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const remoteDisplayEntries = () => displays.list();
export const instanceManagerActor = () => manager;
export async function assignInstanceManager(next: ActorId | null): Promise<void> {
  if (next === manager) return;
  const previous = manager;
  if (previous && context) {
    for (const id of owned.keys()) {
      PostMan.PostMessage({
        target: previous,
        type: "UNPUBLISH",
        payload: { instanceId: context, id },
      });
    }
  }
  manager = next;
  context = null;
  updateSession();
  unsubscribe();
  await displays.dispose();
  displays = new RemoteDisplays();
  unsubscribe = displays.subscribe(() => {
    for (const listener of listeners) listener();
  });
  for (const listener of listeners) listener();
  if (previous) {
    PostMan.PostMessage({
      target: previous,
      type: "DETACH_CLIENT",
      payload: { actorId: PostMan.defaultInstance.id },
    });
  }
  if (next) {
    await PostMan.PostMessage({
      target: next,
      type: "ATTACH_CLIENT",
      payload: { actorId: PostMan.defaultInstance.id },
    }, true);
  }
}
export function receiveInstanceObjects(update: InstanceObjectsUpdate, sender: ActorId): boolean {
  if (!manager || sender !== manager) return false;
  if (context !== update.instanceId) {
    context = update.instanceId;
    updateSession();
    for (const [id, delegate] of owned) publishOwned(id, delegate);
  }
  displays.update(update);
  return true;
}

// Only the renderer publishes its own delegates; manager/instance changes republish current objects.
let source: ActorId | null = null;
let context: string | null = null;
let withheld = false;
let session: {
  manager: ActorId | null;
  source: ActorId | null;
  instanceId: string | null;
  /** Nothing of ours is published for now (`withholdOwnedDisplays`). */
  withheld: boolean;
} = {
  manager,
  source,
  instanceId: context,
  withheld,
};
const owned = new Map<string, ActorId>();
export const sharedSceneSession = () => session;
export function assignInstanceSource(next: ActorId | null): void {
  source = next;
  updateSession();
}
function updateSession(): void {
  session = { manager, source, instanceId: context, withheld };
  for (const listener of listeners) listener();
}
/**
 * Takes our shared displays out of the instance until called with false. They come back with new
 * delegates, which someone who was cut off meanwhile does not know.
 */
export function withholdOwnedDisplays(next: boolean): void {
  if (withheld === next) return;
  withheld = next;
  updateSession();
}
function publishOwned(id: string, delegate: ActorId): void {
  if (!manager || !context) return;
  void PostMan.PostMessage({
    target: manager,
    type: "PUBLISH",
    payload: {
      instanceId: context,
      object: { id, kind: "display", delegate },
    },
  }, true).catch((error) => console.error("[shared-scene] publish:", error));
}
export function registerOwnedDisplay(id: string, delegate: ActorId): () => void {
  owned.set(id, delegate);
  publishOwned(id, delegate);
  return () => {
    if (owned.get(id) !== delegate) return;
    owned.delete(id);
    if (manager && context) {
      PostMan.PostMessage({
        target: manager,
        type: "UNPUBLISH",
        payload: { instanceId: context, id },
      });
    }
  };
}
