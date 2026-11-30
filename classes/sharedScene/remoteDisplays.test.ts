import { assertEquals } from "@std/assert";
import type { ActorId } from "../../submodules/stageforge/mod.ts";
import type { DisplayDelegate } from "./displayDelegate.ts";
import { RemoteDisplays } from "./remoteDisplays.ts";

Deno.test("remote display reconciliation fences late connections and orders directory changes", async () => {
  const pending = new Map<string, (delegate: DisplayDelegate) => void>();
  const disposed: string[] = [];
  const replicas = new RemoteDisplays((id) => new Promise((resolve) => pending.set(id, resolve)));
  const descriptor = (delegate: string) => ({
    manager: "manager" as ActorId,
    id: "screen",
    kind: "display",
    delegate: delegate as ActorId,
  });
  const reply = (id: string): DisplayDelegate => ({
    actorId: id as ActorId,
    ownerActorId: id as ActorId,
    ready: Promise.resolve(),
    snapshot: () => {
      throw new Error("unused");
    },
    presentationPose: () => {
      throw new Error("unused");
    },
    subscribe: () => () => {},
    pointer: () => {},
    pointers: () => [],
    subscribePointers: () => () => {},
    beginGrab: () => {
      throw new Error("unused");
    },
    updateGrab: () => {},
    endGrab: () => {},
    acquireContent: async () => { throw new Error("unused"); },
    releaseContent: async () => {},
    dispose: async () => {
      disposed.push(id);
    },
  });
  replicas.update({ instanceId: "room", revision: 1, objects: [descriptor("old")] });
  replicas.update({ instanceId: "room", revision: 2, objects: [descriptor("new")] });
  pending.get("new")!(reply("new"));
  pending.get("old")!(reply("old"));
  await replicas.settled();
  assertEquals(replicas.list().map((entry) => entry.display?.delegate.actorId), ["new" as ActorId]);
  assertEquals(disposed, ["old"]);
  replicas.update({ instanceId: "room", revision: 1, objects: [] });
  assertEquals(replicas.list().length, 1);
  replicas.update({ instanceId: "room", revision: 3, objects: [descriptor("pending")] });
  replicas.update({ instanceId: "room", revision: 4, objects: [] });
  pending.get("pending")!(reply("pending"));
  await replicas.settled();
  assertEquals(replicas.list(), []);
  assertEquals(disposed.sort(), ["new", "old", "pending"]);
  await replicas.dispose();
});
