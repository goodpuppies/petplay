import { type ActorId, actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import type { InstanceObjectsUpdate } from "../../classes/instanceManager.ts";
let update: InstanceObjectsUpdate | null = null;
new PostMan(actorState({ name: "instanceTestClient" }), {
  INSTANCE_OBJECTS: (payload: InstanceObjectsUpdate) => {
    update = payload;
  },
  GET: () => update,
  CALL: (payload: { target: ActorId; type: string; payload: unknown }) =>
    PostMan.PostMessage(payload, true),
});
