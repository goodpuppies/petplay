import { assertEquals } from "@std/assert";
import { FakeTime } from "@std/testing/time";
import { PeerNotices } from "../../classes/peerNotices.ts";
import { createPeerTrustPromptStore } from "../../classes/environment/peerTrustPromptStore.ts";

function recorder() {
  const log: string[] = [];
  const notices = new PeerNotices({
    show: (message) => log.push(message.text),
    hide: (id) => log.push(`hide ${id}`),
  });
  return { log, notices };
}

const bob = { actorId: "peers@2", displayName: "Bob" };

Deno.test("peer notices: found, wants to connect, connected, left; each once", () => {
  using time = new FakeTime();
  const { log, notices } = recorder();
  notices.searchStarted("peers@2");
  notices.searchEnded("peers@2");
  notices.update([{ ...bob, trust: "not_in_instance" }]);
  notices.update([{ ...bob, trust: "pending" }]);
  notices.update([{ ...bob, trust: "pending" }]);
  assertEquals(log, ["Found another PetPlay", "Bob wants to connect"]);
  time.tick(1500);
  assertEquals(log.at(-1), "hide peer-search");
  // A handshake that repeats says nothing.
  notices.searchStarted("peers@2");
  notices.searchEnded("peers@2");
  notices.update([{ ...bob, trust: "trusted" }]);
  notices.left("peers@2");
  time.tick(5000);
  assertEquals(log.slice(3), ["Bob connected", "Bob left"]);
});

Deno.test("peer notices: several searches are one notice", () => {
  using time = new FakeTime();
  const { log, notices } = recorder();
  notices.searchStarted("peers@1");
  time.tick(1000);
  notices.searchEnded("peers@1");
  notices.searchStarted("peers@2");
  time.tick(3000);
  assertEquals(log, ["Found another PetPlay"]);
  notices.searchEnded("peers@2");
  time.tick(0);
  assertEquals(log, ["Found another PetPlay", "hide peer-search"]);
});

Deno.test("trust prompt: waits after the notice, and not for someone who left meanwhile", () => {
  using time = new FakeTime();
  const store = createPeerTrustPromptStore(() => 2000);
  let changes = 0;
  store.subscribe(() => changes++);
  const peer = {
    ...bob,
    personId: "usr_bob",
    fingerprint: "1111",
    inInstance: true,
    trust: "pending" as const,
  };
  store.setPeers([peer]);
  time.tick(1000);
  // Updates in between do not start the wait again.
  store.setPeers([peer]);
  assertEquals(store.prompts().length, 0);
  time.tick(1000);
  assertEquals(store.prompts().length, 1);
  assertEquals(changes, 1);
  store.setPeers([]);
  assertEquals(store.prompts().length, 0);
  store.setPeers([peer]);
  time.tick(500);
  store.setPeers([]);
  time.tick(5000);
  assertEquals(store.prompts().length, 0);
});
