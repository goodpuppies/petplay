import { assertEquals } from "@std/assert";
import { petplayRemotePolicy } from "./remotePolicy.ts";
import {
  type ActorId,
  type Carrier,
  type Message,
  RemoteConnection,
  type RemoteHost,
} from "../submodules/stageforge/mod.ts";

function fakeCarrier(overrides: Partial<Carrier> = {}): Carrier {
  return {
    send() {},
    onmessage: null,
    onclose: null,
    close() {},
    ...overrides,
  };
}

function fakeConnection(opts: {
  tier: "discovery" | "direct";
  verified?: boolean;
  peer?: string;
}): RemoteConnection {
  const host: RemoteHost = {
    isLocal: () => false,
    hasRoute: () => false,
    attachProxy: (id) => id,
    detachProxy: () => true,
    deliver: async () => {},
    topicRecord: () => {},
    describeContact: () => null,
    ensureRoute: async () => {},
  };
  const conn = new RemoteConnection(
    host,
    fakeCarrier({
      tier: opts.tier,
      peer: opts.peer ?? "peer-a",
      channelBinding: "cb-test",
      pqAuth: opts.verified ?? (opts.tier === "direct"),
    }),
    "iroh",
    null,
  );
  if (opts.verified !== undefined) conn.verified = opts.verified;
  return conn;
}

function msg(to: string, type: string, fm = "vrcPeers@remote"): Message {
  return { address: { fm: fm as ActorId, to: to as ActorId }, type, payload: null };
}

Deno.test("petplayRemotePolicy blocks lifecycle, internal __*, and webxr admin messages even on verified direct links", () => {
  const policy = petplayRemotePolicy();
  const direct = fakeConnection({ tier: "direct", verified: true });

  for (
    const denied of [
      "INIT",
      "SHUTDOWN",
      "SHUTDOWN_AND_CLOSE",
      "HOTPATCH",
      "HOTINFO",
      "SNAPSHOT",
      "RESTORE",
      "__INIT__",
      "__SHUTDOWN__",
      "__SNAPSHOT__",
      "__RESTORE__",
      "__HEALTH__",
    ]
  ) {
    assertEquals(policy(msg("webxr@1", denied), direct), false, `${denied} must be denied`);
    assertEquals(policy(msg("delegate@1", denied), direct), false, `${denied} on delegate must be denied`);
  }

  for (
    const webxrLocal of [
      "SETSETTING",
      "SETPASSTHROUGHKEY",
      "INSTANCE_OBJECTS",
      "GETSETTINGS",
      "TOAST",
      "ASSIGN_INSTANCE_MANAGER",
    ]
  ) {
    assertEquals(
      policy(msg("webxr@1", webxrLocal), direct),
      false,
      `webxr.${webxrLocal} must be local-only`,
    );
  }

  // Unverified direct connection is held to the discovery allowlist.
  const unverifiedDirect = fakeConnection({ tier: "direct", verified: false });
  assertEquals(policy(msg("vrcPeers@1", "CHALLENGE"), unverifiedDirect), true);
  assertEquals(policy(msg("delegate@1", "CALL"), unverifiedDirect), false);
  assertEquals(policy(msg("delegate@1", "CALL"), direct), true);
});

Deno.test("RemoteConnection blocks local actor fm spoofing and cross-peer route hijacking", async () => {
  const localActors = new Set<ActorId>(["webxr@local" as ActorId, "instanceManager@local" as ActorId]);
  const routes = new Map<ActorId, Worker>();
  const delivered: Message[] = [];
  const connections = new Set<RemoteConnection>();

  const host: RemoteHost = {
    isLocal: (id) => localActors.has(id),
    hasRoute: (id) => localActors.has(id) || routes.has(id),
    attachProxy: (id, worker) => {
      routes.set(id, worker);
      return id;
    },
    replaceProxy: (id, worker) => {
      routes.set(id, worker);
      return id;
    },
    detachProxy: (id, expected) => {
      if (expected && routes.get(id) !== expected) return false;
      return routes.delete(id);
    },
    deliver: async (m) => {
      delivered.push(m);
    },
    canAdoptRoute: (actorId, connection) => {
      if (localActors.has(actorId)) return false;
      const active = routes.get(actorId);
      if (!active) return true;
      const owner = [...connections].find((c) => c.routeWorker(actorId) === active) ?? null;
      if (!owner || owner === connection) return true;
      if (owner.tier === "discovery" && connection.tier === "direct") return true;
      if (owner.tier === "direct" && connection.tier === "direct" && owner.peerId === connection.peerId) {
        return true;
      }
      return false;
    },
    topicRecord: () => {},
    describeContact: () => null,
    ensureRoute: async () => {},
  };

  const carrierX = fakeCarrier({ tier: "direct", peer: "peer-x", pqAuth: true });
  const carrierY = fakeCarrier({ tier: "direct", peer: "peer-y", pqAuth: true });
  const connX = new RemoteConnection(host, carrierX, "iroh", null);
  const connY = new RemoteConnection(host, carrierY, "iroh", null);
  connections.add(connX);
  connections.add(connY);

  // Peer Y establishes its own actor route.
  carrierY.onmessage?.(msg("webxr@local", "PING", "instanceManager@peer-y"));
  await Promise.resolve();
  assertEquals(delivered.length, 1);
  const ownerBefore = routes.get("instanceManager@peer-y" as ActorId);

  // Peer X attempts to spoof a local actor (`instanceManager@local`).
  carrierX.onmessage?.(msg("webxr@local", "INSTANCE_OBJECTS", "instanceManager@local"));
  // Peer X attempts to spoof Peer Y's actor (`instanceManager@peer-y`) and hijack its route.
  carrierX.onmessage?.(msg("webxr@local", "SYNC", "instanceManager@peer-y"));
  await Promise.resolve();

  assertEquals(delivered.length, 1, "spoofed local and cross-peer messages must be dropped");
  assertEquals(
    routes.get("instanceManager@peer-y" as ActorId),
    ownerBefore,
    "Peer X must not hijack Peer Y's route",
  );
});

Deno.test("RemoteConnection rejects pending outbound callbacks when the connection closes", async () => {
  const localActors = new Set<ActorId>(["instanceManager@local" as ActorId]);
  const delivered: Message[] = [];
  const host: RemoteHost = {
    isLocal: (id) => localActors.has(id),
    hasRoute: () => false,
    attachProxy: (id) => id,
    detachProxy: () => true,
    deliver: async (m) => {
      delivered.push(m);
    },
    topicRecord: () => {},
    describeContact: () => null,
    ensureRoute: async () => {},
  };

  const carrier = fakeCarrier({ tier: "direct", peer: "peer-drop", pqAuth: true });
  const conn = new RemoteConnection(host, carrier, "iroh", null);
  conn.send({
    address: { fm: "instanceManager@local" as ActorId, to: "instanceManager@remote" as ActorId },
    type: "SYNC:cb-123",
    payload: { instanceId: "room", subscription: "sub-1" },
  });

  // Simulate connection drop before the remote peer replies.
  carrier.onclose?.("link dropped");
  await Promise.resolve();

  assertEquals(delivered.length, 1);
  assertEquals(delivered[0].type, "SYNC:cb-123");
  assertEquals(delivered[0].reply, true);
  assertEquals(delivered[0].address.to, "instanceManager@local" as ActorId);
  const err = (delivered[0].payload as { __actorError?: { event?: string; type?: string } })
    .__actorError;
  assertEquals(err?.event, "connection-closed");
  assertEquals(err?.type, "SYNC");
});
