import { assertEquals } from "@std/assert";
import type { IrohConnectionInfo } from "./irohCarrier.ts";
import { peerLinkState } from "./peerLinks.ts";
import { petplayRemotePolicy } from "./remotePolicy.ts";
import type { ActorId, RemoteConnection } from "../submodules/stageforge/mod.ts";

function connection(
  conn: number,
  tier: "discovery" | "direct",
  path: "direct" | "relay" | null,
  rttMs = 0,
): IrohConnectionInfo {
  return {
    conn,
    peer: `${tier}-id`,
    tier,
    path: path && { path, remote: "", rttMs, open: [], since: 0 },
  };
}
const wanted = { wanted: true, disconnected: false };
const direct = { peerId: "direct-id", tier: "direct" };
const discovery = { peerId: "discovery-id", tier: "discovery" };

Deno.test("peerLinkState: the path of the connection in use, newest first", () => {
  assertEquals(
    peerLinkState({ ...wanted, route: direct }, [
      connection(1, "discovery", "relay", 90),
      connection(2, "direct", "relay", 80),
      connection(3, "direct", "direct", 12),
    ]),
    { state: "direct", rttMs: 12 },
  );
  assertEquals(
    peerLinkState({ ...wanted, route: direct }, [connection(2, "direct", "relay", 80)]),
    { state: "relay", rttMs: 80 },
  );
});

Deno.test("peerLinkState: the discovery relay alone is not the trusted link", () => {
  const connections = [connection(1, "discovery", "relay", 90)];
  assertEquals(peerLinkState({ ...wanted, route: discovery }, connections), {
    state: "connecting",
    rttMs: 90,
  });
  assertEquals(
    peerLinkState({ wanted: false, disconnected: false, route: discovery }, connections),
    { state: "none", rttMs: 90 },
  );
});

Deno.test("peerLinkState: disconnected, no route yet, and multiplayer off", () => {
  assertEquals(peerLinkState({ wanted: false, disconnected: true, route: discovery }, []), {
    state: "disconnected",
    rttMs: null,
  });
  assertEquals(peerLinkState({ ...wanted, route: null }, []), { state: "connecting", rttMs: null });
  assertEquals(peerLinkState({ ...wanted, route: null }, null), { state: "none", rttMs: null });
});

Deno.test("another PetPlay cannot disconnect, connect or list this one's peers", () => {
  const policy = petplayRemotePolicy();
  const trusted = { tier: "direct", verified: true } as RemoteConnection;
  for (const type of ["DISCONNECTPEER", "CONNECTPEER", "PEERLINKS"]) {
    const message = {
      address: { fm: "peers@remote" as ActorId, to: "peers@here" as ActorId },
      type,
      payload: null,
    };
    assertEquals(policy(message, trusted), false, type);
  }
});
