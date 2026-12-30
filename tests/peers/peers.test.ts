/**
 * End-to-end two-process test for VRChat instance discovery + TOFU trust over Stageforge iroh:
 *   1. Alice and Bob both enter the same VRChat instance in their respective logs.
 *   2. Both auto-join the hashed instance topic and complete mutual Ed25519 handshakes over iroh.
 *   3. Alice sees Bob as `pending`, runs `TRUST`, and Bob becomes `trusted`.
 *   4. Bob restarts with the same persisted identity -> Alice auto-trusts Bob with zero prompt.
 *   5. Mallory joins the same instance claiming Bob's `usr_...` with a different key -> Alice flags
 *      Mallory as `key_mismatch`.
 */
import { friendsCodeFunctions } from "../../classes/friendsCode.ts";
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { PostalService } from "../../submodules/stageforge/mod.ts";
import type { ActorId } from "../../submodules/stageforge/src/lib/types.ts";
import { irohCarrier } from "../../classes/irohCarrier.ts";
import type { PeerInfo } from "../../petplay/peers.ts";
import { configureWithPresence } from "./withPresence.ts";

const INSTANCE =
  "wrld_266523e8-9161-40da-acd0-6bd82e075833:93162~hidden(usr_alice)~region(eu)";
const ALICE_ID = "usr_11111111-1111-1111-1111-111111111111";
const BOB_ID = "usr_22222222-2222-2222-2222-222222222222";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string) {
  const until = Date.now() + 20_000;
  let value = await read();
  while (!ok(value)) {
    if (Date.now() > until) throw new Error(`${what}: last ${JSON.stringify(value)}`);
    await sleep(100);
    value = await read();
  }
  return value;
}

function makeLog(selfName: string, selfId: string, players: Array<[string, string]>): string {
  const lines = [
    `2026.11.20 19:30:00 Debug      -  [Authentication - X] Preforming post login checks for ${selfName} (${selfId})`,
    `2026.11.20 19:30:01 Debug      -  [Behaviour] Entering Room: Popcorn Palace`,
    `2026.11.20 19:30:01 Debug      -  [Behaviour] Joining ${INSTANCE}`,
    ...players.map(
      ([name, id]) => `2026.11.20 19:30:05 Debug      -  [Behaviour] OnPlayerJoined ${name} (${id})`,
    ),
  ];
  return lines.join("\n") + "\n";
}

function spawnPeer(relayUrl: string, logDir: string, identityPath: string, trustPath: string) {
  return new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      "--no-check",
      new URL("./peerChild.ts", import.meta.url).href,
      relayUrl,
      logDir,
      identityPath,
      trustPath,
      ALICE_ID,
    ],
    stdout: "null",
    stderr: "inherit",
  }).spawn();
}

Deno.test({
  name: "peers discovers instance peer over iroh, pins TOFU trust, auto-trusts on reconnect, and catches key mismatch",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const tmp = Deno.makeTempDirSync({ prefix: "petplay-vrcpeers-e2e-" });
    const aliceLogDir = join(tmp, "alice-logs");
    const bobLogDir = join(tmp, "bob-logs");
    const malloryLogDir = join(tmp, "mallory-logs");
    Deno.mkdirSync(aliceLogDir);
    Deno.mkdirSync(bobLogDir);
    Deno.mkdirSync(malloryLogDir);

    const players: Array<[string, string]> = [["Alice", ALICE_ID], ["Bob", BOB_ID]];
    Deno.writeTextFileSync(
      join(aliceLogDir, "output_log_2026-11-20_19-30-00.txt"),
      makeLog("Alice", ALICE_ID, players),
    );
    Deno.writeTextFileSync(
      join(bobLogDir, "output_log_2026-11-20_19-30-00.txt"),
      makeLog("Bob", BOB_ID, players),
    );
    Deno.writeTextFileSync(
      join(malloryLogDir, "output_log_2026-11-20_19-30-00.txt"),
      makeLog("Bob", BOB_ID, players),
    );

    const clients = new Set<WebSocket>();
    const observedWireRecords: Array<Record<string, unknown>> = [];
    const relay = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onopen = () => clients.add(socket);
      socket.onclose = () => clients.delete(socket);
      socket.onmessage = (event) => {
        if (typeof event.data === "string") {
          observedWireRecords.push(JSON.parse(event.data) as Record<string, unknown>);
        }
        for (const client of clients) {
          if (client.readyState === WebSocket.OPEN) client.send(event.data);
        }
      };
      return response;
    });
    const relayUrl = `ws://127.0.0.1:${relay.addr.port}/`;

    const iroh = irohCarrier({ local: true });
    const postal = new PostalService();
    postal.functions = { ...postal.functions, ...friendsCodeFunctions };
    postal.registerRemoteCarrier(iroh);
    postal.initSignalingClient(relayUrl);
    const alice = await postal.add("../../petplay/peers.ts", import.meta.url);
    const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
      postal.PostMessage({ target, type, payload }, true) as Promise<T>;

    await configureWithPresence(postal, alice, {
      logDir: aliceLogDir,
      identityPath: join(tmp, "alice-id.json"),
      trustPath: join(tmp, "alice-trust.json"),
      pollIntervalMs: 50,
    });

    const bobIdPath = join(tmp, "bob-id.json");
    const bobTrustPath = join(tmp, "bob-trust.json");
    let bobChild: Deno.ChildProcess | null = spawnPeer(relayUrl, bobLogDir, bobIdPath, bobTrustPath);
    let malloryChild: Deno.ChildProcess | null = null;

    try {
      // 0. A CHALLENGE lacking a valid raw-instanceId preimage proof (e.g. someone who only knows
      //    the public topic hash) is rejected without revealing Alice's userId or publicKey.
      const rejectedBadProof = await call<unknown>(alice, "CHALLENGE", {
        from: "SYSTEM",
        nonce: "probe-nonce",
        instanceProof: "not-a-valid-preimage-proof",
      });
      assertEquals(rejectedBadProof, null);
      const rejectedSpoofedFrom = await call<unknown>(alice, "CHALLENGE", {
        from: "peers@probe",
        nonce: "probe-nonce",
        instanceProof: "not-a-valid-preimage-proof",
      });
      assertEquals(rejectedSpoofedFrom, null);

      // 1. Alice discovers Bob as `pending`.
      const [bob1] = await eventually(
        () => call<PeerInfo[]>(alice, "LISTPEERS"),
        (list) => list.some((p) => p.personId === `vrchat:${BOB_ID}`),
        "Alice discovers Bob on the instance topic",
      );
      assertEquals(bob1.displayName, "Bob");
      assertEquals(bob1.inInstance, true);
      assertEquals(bob1.trust, "pending");

      // Every topic-server frame must be sealed: no plaintext actorId, routes, or raw instanceId.
      assertEquals(observedWireRecords.length > 0, true);
      for (const wire of observedWireRecords) {
        assertEquals(typeof wire.sealed, "string");
        assertEquals("actorId" in wire, false);
        assertEquals("routes" in wire, false);
        const raw = JSON.stringify(wire);
        assertEquals(raw.includes("peers@"), false);
        assertEquals(raw.includes("wrld_"), false);
      }

      // Forged plaintext or corrupted sealed records from a malicious topic server are ignored.
      const topic = String(observedWireRecords[0].topic);
      for (const client of clients) {
        if (client.readyState !== WebSocket.OPEN) continue;
        client.send(JSON.stringify({
          type: "join",
          topic,
          actorId: "peers@forged-plaintext",
          routes: [{ transport: "iroh", endpoint: { id: "forged", addrs: ["127.0.0.1:1"] } }],
        }));
        client.send(JSON.stringify({
          type: "join",
          topic,
          sealed: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        }));
      }
      await sleep(150);
      const afterForge = await call<PeerInfo[]>(alice, "LISTPEERS");
      assertEquals(afterForge.some((p) => p.actorId.includes("forged")), false);

      // 2. Alice trusts Bob (TOFU).
      await call(alice, "TRUST", { userId: BOB_ID });
      const peersAfterTrust = await call<PeerInfo[]>(alice, "LISTPEERS");
      assertEquals(peersAfterTrust.find((p) => p.personId === `vrchat:${BOB_ID}`)?.trust, "trusted");

      const status = await call<{ instanceManager: ActorId }>(alice, "STATUS");
      await eventually(
        () => call<{ peers: Array<{ id: ActorId; error: string | null }> }>(status.instanceManager, "STATUS"),
        view => view.peers.length === 1 && view.peers[0].error === null,
        "mutually trusted peers introduce their instance managers over direct Iroh",
      );
      const routes = postal.functions.INSPECT(null, { address: { fm: "SYSTEM" as ActorId, to: "SYSTEM" as ActorId }, type: "INSPECT", payload: null }) as Array<{ actorId: string; proxyTransport?: string }>;
      assertEquals(routes.some(route => route.actorId.startsWith("instanceManager@") && route.proxyTransport === "iroh"), true);

      // 3. Bob leaves and restarts with the same persisted identity -> auto-trusted.
      bobChild.kill("SIGTERM");
      await bobChild.status;
      bobChild = null;
      await eventually(
        () => call<PeerInfo[]>(alice, "LISTPEERS"),
        (list) => list.length === 0,
        "Alice sees Bob leave",
      );

      await eventually(
        () => call<{ peers: unknown[] }>(status.instanceManager, "STATUS"),
        view => view.peers.length === 0,
        "departed peer manager is removed from the admitted graph",
      );

      bobChild = spawnPeer(relayUrl, bobLogDir, bobIdPath, bobTrustPath);
      const [bob2] = await eventually(
        () => call<PeerInfo[]>(alice, "LISTPEERS"),
        (list) => list.some((p) => p.personId === `vrchat:${BOB_ID}`),
        "Alice rediscovers Bob after restart",
      );
      assertEquals(bob2.publicKey, bob1.publicKey);
      assertEquals(bob2.trust, "trusted");

      // 4. Mallory joins claiming Bob's userId with a different key -> flagged `key_mismatch`.
      bobChild.kill("SIGTERM");
      await bobChild.status;
      bobChild = null;
      await eventually(
        () => call<PeerInfo[]>(alice, "LISTPEERS"),
        (list) => list.length === 0,
        "Alice sees Bob leave before Mallory joins",
      );

      malloryChild = spawnPeer(
        relayUrl,
        malloryLogDir,
        join(tmp, "mallory-id.json"),
        join(tmp, "mallory-trust.json"),
      );
      const [mallory] = await eventually(
        () => call<PeerInfo[]>(alice, "LISTPEERS"),
        (list) => list.some((p) => p.personId === `vrchat:${BOB_ID}`),
        "Alice sees Mallory claiming Bob's userId",
      );
      assertEquals(mallory.trust, "key_mismatch");
    } finally {
      if (bobChild) {
        bobChild.kill("SIGTERM");
        await bobChild.status.catch(() => {});
      }
      if (malloryChild) {
        malloryChild.kill("SIGTERM");
        await malloryChild.status.catch(() => {});
      }
      await postal.shutdown(alice, { bestEffort: true });
      postal.closeRemote("test done");
      await iroh.stop();
      for (const client of clients) client.close();
      await relay.shutdown();
      Deno.removeSync(tmp, { recursive: true });
    }
  },
});
