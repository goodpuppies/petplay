import { assertEquals } from "@std/assert";
import { FeedLeases } from "./feedLeases.ts";
Deno.test("instance feed leases share encoders and preserve legacy feed users", async () => {
  const stopped: string[] = [];
  const leases = new FeedLeases<string, string>((r) => r, async (r) => r, async (r) => {
    stopped.push(r);
  });
  await leases.acquire("A", "screen");
  await leases.acquire("B", "screen");
  await leases.release("A");
  assertEquals(stopped, []);
  await leases.legacyStart("screen");
  await leases.release("B");
  assertEquals(stopped, []);
  await leases.acquire("C", "screen");
  await leases.legacyStop("screen");
  assertEquals(stopped, []);
  await leases.release("C");
  assertEquals(stopped, ["screen"]);
  await leases.release("C");
  assertEquals(stopped, ["screen"]);
});
Deno.test("withdrawing while capture starts stops the late encoder", async () => {
  let finish!: (feed: string) => void;
  const events: string[] = [];
  const leases = new FeedLeases<string, string>((r) => r, () =>
    new Promise((resolve) => {
      finish = resolve;
    }), async (r) => {
    events.push(r);
  });
  const acquire = leases.acquire("viewer", "screen");
  await Promise.resolve();
  await Promise.resolve();
  const release = leases.release("viewer");
  finish("capability");
  await acquire;
  await release;
  assertEquals(events, ["screen"]);
});
Deno.test("cutting someone off stops every encoder, and the others get a new one", async () => {
  const events: string[] = [];
  const leases = new FeedLeases<string, string>((r) => r, async (r) => {
    events.push(`start ${r}`);
    return r;
  }, async (r) => {
    events.push(`stop ${r}`);
  });
  await leases.acquire("A", "screen");
  await leases.acquire("B", "screen");
  await leases.legacyStart("window");
  events.length = 0;
  await leases.revokeAll();
  assertEquals(events.sort(), ["stop screen", "stop window"]);
  events.length = 0;
  await leases.revokeAll();
  await leases.release("A");
  assertEquals(events, []);
  await leases.acquire("B2", "screen");
  await leases.release("B2");
  assertEquals(events, ["start screen", "stop screen"]);
});
