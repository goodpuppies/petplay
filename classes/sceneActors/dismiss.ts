import { type ActorId, PostMan, System } from "../../submodules/stageforge/mod.ts";

/**
 * Asks the `sceneActors` that runs this worker's app to take it away: for everyone if it is this
 * user's own, and only here if it is a copy of someone else's. False when nothing here runs it.
 */
export async function dismissSceneActor(): Promise<boolean> {
  const actors = await PostMan.PostMessage(
    { target: System, type: "INSPECT", payload: null },
    true,
  ) as { actorId: ActorId; ownership?: string }[];
  for (const { actorId, ownership } of actors) {
    // Peers' are known here too; tests have several of their own.
    if (!actorId.startsWith("sceneActors@") || ownership === "external") continue;
    if (await PostMan.PostMessage({ target: actorId, type: "DISMISS", payload: null }, true)) {
      return true;
    }
  }
  return false;
}
