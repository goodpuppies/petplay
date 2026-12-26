import { type Message, PostMan, System } from "../../submodules/stageforge/mod.ts";
/** Guard privileged control even when a live hub still has its previous policy loaded. */
export async function requireLocalActor(message: Message): Promise<void> {
  // This process's own hub; a remote connection cannot claim to be it.
  if (message.address.fm === System) return;
  const actors = await PostMan.PostMessage(
    { target: System, type: "INSPECT", payload: null },
    true,
  ) as Array<{ actorId: string; ownership?: string }>;
  if (
    !actors.some((actor) => actor.actorId === message.address.fm && actor.ownership !== "external")
  ) throw new Error("This operation requires a local actor");
}
