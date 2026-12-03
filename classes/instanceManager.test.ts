import { assertEquals, assertRejects } from "@std/assert";
import { type ActorId, PostalService } from "../submodules/stageforge/mod.ts";
import type { InstanceObjectsUpdate } from "./instanceManager.ts";
import { petplayRemotePolicy } from "./remotePolicy.ts";

Deno.test("instance managers reconcile shared objects without media or rendering", async () => {
  const postal = new PostalService();
  PostalService.performanceLoggingActive = false;
  const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload }, true) as Promise<T>;
  const a = await postal.add("../petplay/instanceManager.ts", import.meta.url);
  const b = await postal.add("../petplay/instanceManager.ts", import.meta.url);
  const ca = await postal.add("../tests/instance-manager/client.ts", import.meta.url);
  const cb = await postal.add("../tests/instance-manager/client.ts", import.meta.url);
  const context = (manager: ActorId, peer: ActorId, instanceId = "room") =>
    call(manager, "SET_CONTEXT", { instanceId, peers: [peer] });
  const publish = (delegate: ActorId, instanceId = "room") =>
    call(ca, "CALL", {
      target: a,
      type: "PUBLISH",
      payload: { instanceId, object: { id: "screen", kind: "display", delegate } },
    });
  const waitForObjects = async (count: number, delegate?: ActorId) => {
    for (let i = 0; i < 100; i++) {
      const view = await call<InstanceObjectsUpdate | null>(cb, "GET");
      if (view?.objects.length === count && (!delegate || view.objects[0].delegate === delegate)) {
        return view;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Directory reconciliation did not finish");
  };
  try {
    await context(a, b);
    await context(b, a);
    await call(a, "ATTACH_CLIENT", { actorId: ca });
    await call(b, "ATTACH_CLIENT", { actorId: cb });
    await Promise.all([call(a, "REFRESH"), call(b, "REFRESH")]);
    assertEquals(await publish(ca), true);
    const view = await waitForObjects(1, ca);
    assertEquals(view.objects[0].manager, a);
    assertEquals(await publish(cb), true);
    await waitForObjects(1, cb);
    // An unregistered publisher cannot overwrite a local object.
    assertEquals(
      await call(a, "PUBLISH", {
        instanceId: "room",
        object: { id: "screen", kind: "display", delegate: ca },
      }),
      false,
    );
    // Wrong subscriptions and mismatched instances cannot replace a remote directory.
    assertEquals(
      await call(ca, "CALL", {
        target: b,
        type: "DIRECTORY",
        payload: {
          subscription: "stale",
          directory: { instanceId: "room", epoch: "old", revision: 999, objects: [] },
        },
      }),
      false,
    );
    await assertRejects(() =>
      call(b, "SYNC", { instanceId: "room", subscription: "unauthorized" })
    );
    await call(b, "SET_CONTEXT", { instanceId: "room", peers: [] });
    await waitForObjects(0);
    await context(b, a);
    await call(b, "REFRESH");
    await waitForObjects(1, cb);
    await call(a, "DETACH_CLIENT", { actorId: ca });
    await waitForObjects(0);
    await call(a, "ATTACH_CLIENT", { actorId: ca });
    assertEquals(await publish(ca), true);
    await waitForObjects(1, ca);
    // Re-attaching an already-attached client (e.g. webxr hot reload keeping its actorId)
    // clears stale pre-reload publications.
    await call(a, "ATTACH_CLIENT", { actorId: ca });
    await waitForObjects(0);
    assertEquals(await publish(ca), true);
    await waitForObjects(1, ca);
    // Peer A leaves and rejoins the same room (new epoch) without B calling REFRESH:
    // A's SYNC carries its new epoch and triggers B to sync back, clearing stale objects.
    await call(a, "SET_CONTEXT", { instanceId: null, peers: [] });
    await context(a, b, "room");
    await waitForObjects(0);
    await context(b, a, "other-room");
    await waitForObjects(0);
    await context(a, b, "other-room");
    assertEquals(await publish(ca), false);
    assertEquals((await call<{ local: unknown[] }>(a, "STATUS")).local, []);
  } finally {
    for (const id of [a, b, ca, cb]) await postal.shutdown(id, { bestEffort: true });
  }
});

Deno.test("instance manager administration stays local on both connection tiers", () => {
  const policy = petplayRemotePolicy();
  for (const tier of ["discovery", "direct"] as const) {
    for (
      const type of [
        "SET_CONTEXT",
        "ATTACH_CLIENT",
        "DETACH_CLIENT",
        "PUBLISH",
        "UNPUBLISH",
        "REFRESH",
        "STATUS",
      ]
    ) {
      assertEquals(
        policy({ address: { to: "instanceManager@1" }, type } as never, { tier } as never),
        false,
      );
    }
    for (const type of ["SYNC", "DIRECTORY"]) {
      assertEquals(
        policy(
          { address: { to: "instanceManager@1" }, type } as never,
          { tier, verified: tier === "direct" } as never,
        ),
        tier === "direct",
      );
      if (tier === "direct") {
        assertEquals(
          policy(
            { address: { to: "instanceManager@1" }, type } as never,
            { tier, verified: false } as never,
          ),
          false,
        );
      }
    }
  }
});
