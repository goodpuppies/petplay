/** Isolated test hub. Only loopback HTTP exposes local orchestration, never remote System RPC. */
import { PostalService, System } from "../../submodules/stageforge/mod.ts";
import { irohCarrier } from "../../classes/irohCarrier.ts";
import { friendsCodeFunctions } from "../../classes/friendsCode.ts";
import { petplayRemotePolicy } from "../../classes/remotePolicy.ts";

const postal = new PostalService();
PostalService.performanceLoggingActive = false;
const iroh = irohCarrier({ local: true });
postal.registerRemoteCarrier(iroh);
// PetPlay's policy, with this hub's direct links marked verified: in PetPlay the peers
// handshake confirms a direct link's channel binding (VERIFY_DIRECT) before the policy lets more
// than discovery through, and this hub has no peers actor. The test pairs the hubs explicitly
// (ALLOW_DIRECT), and the managers' reconnects replace connections faster than a test could
// verify each one. Discovery links still get discovery rules.
postal.functions = { ...postal.functions, ...friendsCodeFunctions };
const policy = petplayRemotePolicy();
postal.setRemotePolicy((message, connection) => {
  if (connection.tier === "direct") connection.verified = true;
  return policy(message, connection);
});
console.error(`[remote hub ${Deno.pid}] starting manager`);
const manager = await postal.add("../../petplay/instanceManager.ts", import.meta.url);
console.error(`[remote hub ${Deno.pid}] starting client`);
/** The actor under test: `remoteClient.ts`, or `petplay/sceneActors.ts` for its own test. */
const clientModule = Deno.args[0] ?? "./remoteClient.ts";
const client = await postal.add(clientModule, import.meta.url);
const call = (target: string, type: string, payload: unknown = null) =>
  target === System
    ? postal.functions[type](payload, { address: { fm: System, to: System }, type, payload })
    : postal.PostMessage({ target, type, payload }, true);
if (Deno.args[0] === undefined) {
  await call(client, "CONFIGURE", manager);
  await call(manager, "ATTACH_CLIENT", { actorId: client });
}
console.error(`[remote hub ${Deno.pid}] starting iroh`);
const endpoint = await call(System, "DIRECT_ENDPOINT");
let stopped = false;
async function stop() {
  if (stopped) return;
  stopped = true;
  await postal.shutdownAll({ bestEffort: true });
  postal.closeRemote("test complete");
  await iroh.stop();
}
const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen: () => {} },
  async (request) => {
    try {
      const command = await request.json();
      if (command.type === "STOP") {
        await stop();
        setTimeout(() => void server.shutdown(), 0);
        return Response.json({ ok: true, value: true });
      }
      const value = await call(command.target, command.type, command.payload);
      return Response.json({ ok: true, value });
    } catch (error) {
      return Response.json({ ok: false, error: String(error) });
    }
  },
);
console.log(
  JSON.stringify({ manager, client, endpoint, url: `http://127.0.0.1:${server.addr.port}/` }),
);

await server.finished;
// The hub has already shut down its actors and native carrier. Do not wait for creation timers.
Deno.exit(0);
