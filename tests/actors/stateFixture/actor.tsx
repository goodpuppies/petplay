/** `classes/sceneActors/objectActor.tsx` without a scene, for hubs that have no renderer. */
import { type ActorId, actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import type { StartObject } from "@petplay/classes/sceneActors/protocol.ts";
import { sharedState } from "@petplay/classes/sceneActors/sharedState.ts";
import { SharedPlace } from "@petplay/classes/sceneActors/sharedPlace.ts";
import { VERSION } from "./version.ts";

const heard: string[] = [];
const shared = sharedState({ color: "pink", points: 0 }, {
  actions: { add: (state, by: number) => ({ points: state.points + by }) },
  events: { pet: (at: number, who) => void heard.push(`${who.name} ${at}`) },
});
const place = new SharedPlace();

new PostMan(actorState({ name: "stateFixture", shared, place: place.state }), {
  START: ({ owner }: StartObject) => {
    const name = owner ? "copy" : "owner";
    shared.start({ owner: owner as ActorId | null, name });
    place.start({
      owner: owner as ActorId | null,
      name,
      pose: () => ({ position: [0, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] }),
    });
  },
  SETOWNER: () => true,
  BRING: () => true,
  SET: (color: string) => (shared.set({ color }), true),
  ADD: (by: number) => (shared.do.add(by), true),
  PET: (at: number) => (shared.send.pet(at), true),
  MOVE: (position: [number, number, number]) =>
    place.moveTo({ ...place.snapshot().pose, position }),
  ASK: ({ target, type }: { target: string; type: string }) =>
    PostMan.PostMessage({ target, type, payload: null }, true).then(
      () => "answered",
      (error: unknown) => String(error),
    ),
  STATUS: () => ({
    version: VERSION,
    ...shared.get(),
    x: place.snapshot().pose.position[0],
    people: shared.people.map(({ name }) => name),
    heard,
  }),
});
