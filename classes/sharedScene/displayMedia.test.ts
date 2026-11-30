import { assertEquals } from "@std/assert";
import type { ActorId } from "../../submodules/stageforge/mod.ts";
import type { DisplayDelegate } from "./displayDelegate.ts";
import { DisplayMedia } from "./displayMedia.ts";
Deno.test("replica media binds a share code and cleans receiver and capability on removal", async () => {
  const events: unknown[] = [];
  const delegate = {
    actorId: "replica" as ActorId,
    acquireContent: async () => ({
      code: "capability",
      crop: { x: 0.2, y: 0, width: 0.6, height: 1 },
    }),
    releaseContent: async () => {
      events.push("release");
    },
    snapshot: () => ({ content: { name: "Display" } }),
  } as unknown as DisplayDelegate;
  const media = new DisplayMedia(delegate, {
    create: async () => "receiver" as ActorId,
    start: async (actor, payload) => {
      events.push({ actor, payload });
    },
    shutdown: async (actor) => {
      events.push(actor);
    },
  });
  await media.start();
  assertEquals(media.actor, "receiver");
  assertEquals(media.crop.x, 0.2);
  assertEquals(events[0], {
    actor: "receiver",
    payload: { code: "capability", feedId: "instance:replica", name: "Display", forDisplay: true },
  });
  await media.dispose();
  await media.dispose();
  assertEquals(events.slice(1), ["receiver", "release"]);
});
Deno.test("removing a replica during video acquisition releases the late capability without a receiver", async () => {
  let acquired!: (value: { code: string }) => void;
  let released = 0, created = 0;
  const delegate = {
    acquireContent: () =>
      new Promise((resolve) => {
        acquired = resolve;
      }),
    releaseContent: async () => {
      released++;
    },
  } as unknown as DisplayDelegate;
  const media = new DisplayMedia(delegate, {
    create: async () => {
      created++;
      return "receiver" as ActorId;
    },
    start: async () => {},
    shutdown: async () => {},
  });
  const start = media.start();
  await media.dispose();
  acquired({ code: "late" });
  await start;
  assertEquals({ released, created }, { released: 1, created: 0 });
});
