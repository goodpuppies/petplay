/** Carrying a shared object between people, without actors: each `SharedPlace` posts to the others. */
import { assert, assertEquals, equal } from "@std/assert";
import type { ActorId } from "../../submodules/stageforge/mod.ts";
import type { SharedMessage } from "../../submodules/stageforge/src/lib/SharedState.ts";
import type { DisplayPose } from "../sharedScene/displayDelegate.ts";
import { SharedPlace } from "./sharedPlace.ts";

const at = (x: number): DisplayPose => ({
  position: [x, 1, 0],
  orientation: [0, 0, 0, 1],
  scale: [1, 1, 1],
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `read` gives `want`, a second at most: other tests may keep the machine busy. */
async function soon(read: () => unknown, want: unknown) {
  const until = performance.now() + 1000;
  while (!equal(read(), want) && performance.now() < until) await wait(2);
  assertEquals(read(), want);
}

function people(count: number) {
  const places = new Map<string, SharedPlace>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const make = (id: string) => {
    const place = new SharedPlace();
    place.state.attach("place", {
      id: () => id as ActorId,
      post: (to: ActorId, message: SharedMessage) => {
        const sent = structuredClone(message);
        setTimeout(() => places.get(to)?.state.receive(id as ActorId, sent), 1);
      },
      now: () => Date.now(),
      later: (ms: number, run: () => void) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          run();
        }, ms);
        timers.add(timer);
        return () => {
          timers.delete(timer);
          clearTimeout(timer);
        };
      },
      warn: () => {},
    });
    places.set(id, place);
    return place;
  };
  const owner = make("owner@1");
  owner.start({ owner: null, name: "Ann", pose: () => at(0) });
  const copies = Array.from({ length: count }, (_, i) => {
    const copy = make(`copy@${i}`);
    copy.start({ owner: "owner@1" as ActorId, name: `Friend ${i}`, pose: () => at(99) });
    return copy;
  });
  const x = () => [owner, ...copies].map((place) => place.snapshot().pose.position[0]);
  const end = async () => {
    for (const place of places.values()) {
      await place.dispose();
      place.state.stop();
    }
    for (const timer of timers) clearTimeout(timer);
    await wait(5);
  };
  return { owner, copies, places, x, end };
}

Deno.test("a copy begins where the owner has it, and anyone can carry it", async () => {
  const { owner, copies: [a, b], x, end } = people(2);
  await a!.ready;
  await b!.ready;
  assertEquals(x(), [0, 0, 0]);
  assertEquals([a!.ownerActorId, owner.ownerActorId], ["owner@1", "owner@1"]);
  assert((await a!.beginGrab()).ok);
  a!.updateGrab(at(1));
  assertEquals(a!.presentationPose().position[0], 1, "at once in one's own hand");
  await soon(x, [1, 1, 1]);
  assertEquals(owner.snapshot().grab, { holder: "copy@0", name: "Friend 0" });

  const refused = await b!.beginGrab();
  assertEquals(refused, {
    ok: false,
    reason: "locked",
    holder: "copy@0" as ActorId,
    holderName: "Friend 0",
  });
  b!.updateGrab(at(50));
  b!.endGrab(at(50));
  await wait(20);
  await soon(x, [1, 1, 1]);

  a!.endGrab(at(2));
  assertEquals(a!.presentationPose().position[0], 2);
  await soon(x, [2, 2, 2]);
  assertEquals(b!.snapshot().grab, null);
  assert(owner.moveTo(at(3)));
  await soon(x, [3, 3, 3]);
  assert(b!.moveTo(at(4)));
  await soon(x, [4, 4, 4]);
  await end();
});

Deno.test("two people who take it at once: one has it, and the other knows", async () => {
  const { copies: [a, b], x, end } = people(2);
  await a!.ready;
  await b!.ready;
  const results = await Promise.all([a!.beginGrab(), b!.beginGrab()]);
  assertEquals(results.map(({ ok }) => ok), [true, false]);
  // Let go before the answer came: it is not left in a hand.
  a!.endGrab(at(1));
  const taking = b!.beginGrab();
  b!.endGrab();
  assertEquals((await taking).ok, false);
  await soon(() => b!.snapshot().grab, null);
  assertEquals(x(), [1, 1, 1]);
  await end();
});

Deno.test("held still it stays held; a holder who is gone loses it where it was", async () => {
  const { owner, copies: [a, b], places, x, end } = people(2);
  await a!.ready;
  await b!.ready;
  assert((await a!.beginGrab()).ok);
  a!.updateGrab(at(7));
  await wait(2200);
  assertEquals(owner.snapshot().grab?.holder, "copy@0", "nobody moved it for 2 s");
  places.delete("copy@0");
  await a!.dispose();
  a!.state.snapshot(); // Nothing more comes from it.
  await wait(2200);
  assertEquals(b!.snapshot().grab, null);
  assertEquals([owner, b!].map((place) => place.snapshot().pose.position[0]), [7, 7]);
  assert((await b!.beginGrab()).ok);
  b!.endGrab(at(8));
  await soon(() => x()[0], 8);
  await end();
});

Deno.test("only plausible places, and nobody moves it out of a hand", async () => {
  const { owner, copies: [a, b], x, end } = people(2);
  await a!.ready;
  await b!.ready;
  assertEquals(a!.moveTo({ ...at(5), scale: [0, 1, 1] }), false);
  assert((await a!.beginGrab()).ok);
  await soon(() => b!.snapshot().grab?.name, "Friend 0");
  assertEquals(owner.moveTo(at(5)), false, "someone holds it");
  assertEquals(b!.moveTo(at(5)), false);
  a!.endGrab({ ...at(5), scale: [0, 1, 1] });
  // Let go, and not moved.
  await wait(20);
  await soon(() => owner.snapshot(), { pose: at(0), grab: null });
  await soon(x, [0, 0, 0]);
  await end();
});
