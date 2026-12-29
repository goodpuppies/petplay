/**
 * Second-process peer helper for `tests/peers/peers.test.ts`.
 * Runs a PostalService with loopback iroh + the test topic relay and one `peers` actor.
 */
import { friendsCodeFunctions } from "../../classes/friendsCode.ts";
import { PostalService } from "../../submodules/stageforge/mod.ts";
import { irohCarrier } from "../../classes/irohCarrier.ts";
import { configureWithPresence } from "./withPresence.ts";

const [relayUrl, logDir, identityPath, trustPath, trustUserId] = Deno.args;
const postal = new PostalService();
postal.functions = { ...postal.functions, ...friendsCodeFunctions };
const iroh = irohCarrier({ local: true });
postal.registerRemoteCarrier(iroh);
postal.initSignalingClient(relayUrl);

const peer = await postal.add("../../petplay/peers.ts", import.meta.url);
await configureWithPresence(postal, peer, { logDir, identityPath, trustPath, pollIntervalMs: 50 });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let stopping = false;
Deno.addSignalListener("SIGTERM", async () => {
  stopping = true;
  await postal.shutdown(peer, { timeoutMs: 2000, bestEffort: true });
  // Let the hub process TOPICUPDATE and flush the leave record over the topic WebSocket.
  await sleep(150);
  postal.closeRemote("child done");
  await Promise.race([iroh.stop().catch(() => {}), sleep(2000)]);
  Deno.exit(0);
});

if (trustUserId) {
  // Test-only local admission: the parent still starts with this peer pending.
  let admitted = false;
  while (!admitted && !stopping) {
    try {
      const list = await postal.PostMessage(
        { target: peer, type: "LISTPEERS", payload: null },
        true,
      ) as Array<{ personId: string }>;
      if (list.some((info) => info.personId === `vrchat:${trustUserId}`)) {
        await postal.PostMessage(
          { target: peer, type: "TRUST", payload: { userId: trustUserId } },
          true,
        );
        admitted = true;
      } else await sleep(50);
    } catch (error) {
      if (!stopping) throw error;
    }
  }
}
await new Promise(() => {});
