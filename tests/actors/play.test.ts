import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { type ActorId, PostalService } from "../../submodules/stageforge/mod.ts";
import { decodeCounters, encodeCounters } from "../../actors/fumo/play.ts";

type End = {
  pose: { position: number[]; orientation: number[] };
  holder: string | null;
  touches: { by: string; mine: boolean }[];
  inHand: boolean;
};

async function twoPeople() {
  const postal = new PostalService();
  PostalService.performanceLoggingActive = false;
  const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload }, true) as Promise<T>;
  const a = await postal.add("./playHost.ts", import.meta.url);
  const b = await postal.add("./playHost.ts", import.meta.url);
  const aId = await call<ActorId>(a, "JOIN");
  const bId = await call<ActorId>(b, "JOIN", aId);
  const get = (who: ActorId) => call<End>(who, "GET");
  const until = async (who: ActorId, matches: (end: End) => boolean, what: string) => {
    for (let i = 0; i < 400; i++) {
      const end = await get(who);
      if (matches(end)) return end;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`never: ${what}: ${JSON.stringify(await get(who))}`);
  };
  const close = async () => {
    for (const id of [b, a]) await postal.shutdown(id, { bestEffort: true });
  };
  return { call, a, b, aId, bId, get, until, close };
}

Deno.test("a name carries its counters, and any other name none", () => {
  const counters = { touches: 12, catches: 3, flying: true };
  const label = encodeCounters("a very|long name ".repeat(9), counters);
  assert(label.length <= 64);
  assertEquals(decodeCounters(label), counters);
  assertEquals(decodeCounters("HOMEPC"), null);
});

Deno.test("everyone sees each touch once", async () => {
  const p = await twoPeople();
  try {
    await p.call(p.a, "TOUCH");
    await p.call(p.b, "TOUCH");
    await p.call(p.b, "TOUCH");
    const seen = (end: End) =>
      end.touches.map(({ by }) => by === p.aId ? "a" : "b").sort().join("");
    await p.until(p.a, (end) => seen(end) === "abb", "a sees all three");
    await p.until(p.b, (end) => seen(end) === "abb", "b sees all three");
    // Longer than a pointer is kept.
    await new Promise((resolve) => setTimeout(resolve, 1400));
    await p.call(p.a, "TOUCH");
    await p.until(p.b, (end) => seen(end) === "aabb", "a later touch is one more");
  } finally {
    await p.close();
  }
});

for (const thrower of ["owner", "copy"] as const) {
  Deno.test(`thrown by the ${thrower} it flies, lands on the floor and is free again`, async () => {
    const p = await twoPeople();
    const who = thrower === "owner" ? p.a : p.b;
    try {
      assert(await p.call(who, "THROW", 3));
      await p.until(p.a, ({ pose }) => pose.position[1]! > 2, "it rises past where it was let go");
      for (const id of [p.a, p.b]) {
        const { pose } = await p.until(
          id,
          ({ pose, holder }) => holder === null && pose.position[1]! < 0.21,
          "it lands",
        );
        assertAlmostEquals(pose.position[1]!, 0.2, 1e-6);
        assert(pose.position[0]! > 1, "further away");
      }
      assert(await p.call(thrower === "owner" ? p.b : p.a, "GRAB"), "someone else can take it");
    } finally {
      await p.close();
    }
  });

  Deno.test(`what the ${thrower} threw can be caught in the air`, async () => {
    const p = await twoPeople();
    const [who, other, otherId] = thrower === "owner" ? [p.a, p.b, p.bId] : [p.b, p.a, p.aId];
    try {
      await p.call(who, "THROW", 4);
      await p.until(other, ({ pose, holder }) => pose.position[1]! > 2 && !holder, "it is up");
      assert(await p.call(other, "GRAB"), "caught");
      const { pose, holder, inHand } = await p.get(other);
      assertEquals(holder, otherId);
      assert(inHand && pose.position[1]! > 0.5, "in the air");
      await new Promise((resolve) => setTimeout(resolve, 300));
      assertEquals((await p.get(who)).holder, otherId, "the thrower leaves it alone");
      assertEquals((await p.get(who)).pose.position, pose.position);
    } finally {
      await p.close();
    }
  });
}

Deno.test("let go slowly it stays where it is put", async () => {
  const p = await twoPeople();
  try {
    await p.call(p.b, "THROW", 0.4);
    const { pose } = await p.until(p.a, ({ holder }) => holder === null, "it is free");
    assert(pose.position[1]! > 1.5);
  } finally {
    await p.close();
  }
});
