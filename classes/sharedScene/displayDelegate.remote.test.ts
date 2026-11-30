import { assert, assertEquals } from "@std/assert";
import type { ActorId } from "../../submodules/stageforge/mod.ts";
import type { DisplaySnapshot, GrabResult } from "./displayDelegate.ts";
import type { InstanceObjectsUpdate } from "../instanceManager.ts";
import { hasPetplayMediaBinary } from "../petplayMediaPath.ts";

async function deadline<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 20000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type HubInfo = { manager: ActorId; client: ActorId; endpoint: { id: string }; url: string };
async function spawnHub() {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      "--no-check",
      new URL("../../tests/display-delegate/remoteHub.ts", import.meta.url).href,
    ],
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let info: HubInfo | undefined;
  try {
    while (!info) {
      const { value, done } = await deadline(reader.read(), "hub startup");
      if (done) throw new Error(`Remote hub exited during startup: ${buffer}`);
      buffer += value;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('{"manager":')) {
          info = JSON.parse(line);
          break;
        }
      }
    }
  } catch (error) {
    try {
      child.kill();
    } catch { /* Already exited. */ }
    await child.status;
    await reader.cancel();
    throw error;
  }
  const drain = (async () => {
    while (!(await reader.read()).done) { /* Drain native path logs. */ }
  })();
  const call = async <T>(target: string, type: string, payload: unknown = null): Promise<T> => {
    const response = await fetch(info!.url, {
      method: "POST",
      body: JSON.stringify({ target, type, payload }),
      signal: AbortSignal.timeout(15000),
    });
    const reply = await response.json();
    if (!reply.ok) throw new Error(reply.error);
    return reply.value;
  };
  return {
    ...info!,
    call,
    async stop() {
      try {
        await call("SYSTEM", "STOP");
      } catch {
        try {
          child.kill();
        } catch { /* Already exited. */ }
      }
      await child.status;
      await drain;
    },
  };
}

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (accept(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Remote display state did not converge");
}

type Route = {
  actorId: ActorId;
  ownership: string;
  proxyTransport?: string;
  hostActorId?: ActorId;
};

Deno.test({
  name: "managers introduce hosted display delegates through native iroh proxies between hubs",
  // Needs the native link binary (deno task build:native); CI's check job has none.
  ignore: !hasPetplayMediaBinary({ forLink: true }),
}, async () => {
  const a = await spawnHub();
  let b: Awaited<ReturnType<typeof spawnHub>> | undefined;
  try {
    b = await spawnHub();
    const peer = b;
    // Trusted test pairing is explicit. Only the managers are initially attached remotely.
    await Promise.all([
      a.call("SYSTEM", "ALLOW_DIRECT", { peerId: b.endpoint.id }),
      b.call("SYSTEM", "ALLOW_DIRECT", { peerId: a.endpoint.id }),
    ]);
    await Promise.all([
      a.call("SYSTEM", "CONNECT_DIRECT", { endpoint: b.endpoint, actors: [b.manager] }),
      b.call("SYSTEM", "CONNECT_DIRECT", { endpoint: a.endpoint, actors: [a.manager] }),
    ]);
    await Promise.all([
      a.call(a.manager, "SET_CONTEXT", { instanceId: "remote-test", peers: [b.manager] }),
      b.call(b.manager, "SET_CONTEXT", { instanceId: "remote-test", peers: [a.manager] }),
    ]);
    await Promise.all([a.call(a.manager, "REFRESH"), b.call(b.manager, "REFRESH")]);
    const ownerId = await a.call<ActorId>(a.client, "OWN");
    await eventually(
      () => peer.call<InstanceObjectsUpdate>(peer.client, "OBJECTS"),
      (view) => view.objects.some((object) => object.delegate === ownerId),
    );
    const routes = await b.call<Route[]>("SYSTEM", "INSPECT");
    const owned = (await a.call<Route[]>("SYSTEM", "INSPECT")).find((route) =>
      route.actorId === ownerId
    );
    assertEquals(
      owned?.hostActorId,
      a.client,
      "The authoritative delegate must be hosted in the client worker",
    );
    const route = routes.find((route) => route.actorId === ownerId);
    assert(
      route,
      "Manager publication must introduce the delegate route before replica construction",
    );
    assertEquals(route.ownership, "external");
    assertEquals(route.proxyTransport, "iroh");
    const replicaId = await b.call<ActorId>(b.client, "READY_REPLICA");
    const reverse = (await a.call<Route[]>("SYSTEM", "INSPECT")).find((route) =>
      route.actorId === replicaId
    );
    assertEquals(
      reverse?.ownership,
      "external",
      "SUBSCRIBE must teach the owner's hub the replica return route",
    );
    assertEquals(reverse?.proxyTransport, "iroh");
    assertEquals((await b.call<DisplaySnapshot>(b.client, "GET")).content?.name, "Transport test");
    assertEquals(await b.call(b.client, "CONTENT"), { code: "test-capability-code" });
    await b.call(b.client, "RELEASE_CONTENT");
    const [ownerGrab, replicaGrab] = await Promise.all([
      a.call<GrabResult>(a.client, "BEGIN"),
      b.call<GrabResult>(b.client, "BEGIN"),
    ]);
    assert(ownerGrab.ok !== replicaGrab.ok, "One authority must arbitrate grabs across hubs");
    const winner = ownerGrab.ok ? a : b;
    const pose = { position: [3, 1, 0], orientation: [0, 0, 0, 1], scale: [1, 1, 1] };
    assertEquals(await winner.call(winner.client, "MOVE_RELEASE", pose), { presented: pose });
    await eventually(
      () => peer.call<DisplaySnapshot>(peer.client, "GET"),
      (value) => value.pose.position[0] === 3 && value.grab === null,
    );
    await eventually(
      () => a.call<DisplaySnapshot>(a.client, "GET"),
      (value) => value.pose.position[0] === 3 && value.grab === null,
    );
    // A replacement hosted actor is introduced by the manager without a manual proxy attach.
    const replacement = await a.call<ActorId>(a.client, "OWN");
    assert(replacement !== ownerId);
    await eventually(
      () => peer.call<InstanceObjectsUpdate>(peer.client, "OBJECTS"),
      (view) => view.objects.some((object) => object.delegate === replacement),
    );
    const replacementRoute = (await b.call<Route[]>("SYSTEM", "INSPECT")).find((route) =>
      route.actorId === replacement
    );
    assertEquals(replacementRoute?.ownership, "external");
    await b.call(b.client, "READY_REPLICA");
    assertEquals((await b.call<DisplaySnapshot>(b.client, "GET")).pose.position, [0, 1, 0]);
    await a.call(a.client, "UNPUBLISH");
    await eventually(
      () => peer.call<InstanceObjectsUpdate>(peer.client, "OBJECTS"),
      (view) => view.objects.length === 0,
    );
    assertEquals(
      await b.call(b.client, "REPLICAS"),
      [],
      "Unpublication removes the automatic replica",
    );
    await b.call(b.client, "DISPOSE");
  } finally {
    if (b) await b.stop();
    await a.stop();
  }
});
