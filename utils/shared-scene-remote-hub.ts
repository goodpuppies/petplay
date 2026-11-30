/**
 * Headless Stageforge hub for testing shared scenes across machines over real Iroh: an instance
 * manager plus a synthetic participant (`petplay/sharedSceneRemoteFake.ts`). Run it on the other
 * machine; `utils/shared-scene-remote-fake.ts` drives it over SSH and pairs it with the local
 * PetPlay. Control is HTTP on loopback only (POST {target, type, payload}); remote peers reach
 * only what the Iroh remote policy allows. Runs until SYSTEM STOP or a signal.
 *
 *   deno run -A --no-check utils/shared-scene-remote-hub.ts [--port=47811] [--name=...]
 */
import { PostalService, System } from "../submodules/stageforge/mod.ts";
import { irohCarrier } from "../classes/irohCarrier.ts";
import { petplayRemotePolicy } from "../classes/remotePolicy.ts";

const port = Number(Deno.args.find((a) => a.startsWith("--port="))?.slice(7) ?? 47811);
const name = Deno.args.find((a) => a.startsWith("--name="))?.slice(7);

const postal = new PostalService();
PostalService.performanceLoggingActive = false;
const iroh = irohCarrier();
postal.registerRemoteCarrier(iroh);
postal.setRemotePolicy(petplayRemotePolicy());
const manager = await postal.add("../petplay/instanceManager.ts", import.meta.url);
const client = await postal.add("../petplay/sharedSceneRemoteFake.ts", import.meta.url);
const call = (target: string, type: string, payload: unknown = null) =>
  target === System || target === "SYSTEM"
    ? postal.functions[type](payload, { address: { fm: System, to: System }, type, payload })
    : postal.PostMessage({ target, type, payload }, true);
await call(client, "CONFIGURE", { manager, ...(name ? { name } : {}) });
await call(manager, "ATTACH_CLIENT", { actorId: client });
const endpoint = await call(System, "DIRECT_ENDPOINT");

let stopped = false;
async function stop() {
  if (stopped) return;
  stopped = true;
  await postal.shutdownAll({ bestEffort: true });
  postal.closeRemote("remote fake stopped");
  await iroh.stop();
}
const server = Deno.serve({ hostname: "127.0.0.1", port, onListen: () => {} }, async (request) => {
  try {
    const command = await request.json();
    if (command.type === "STOP") {
      await stop();
      setTimeout(() => void server.shutdown(), 0);
      return Response.json({ ok: true, value: true });
    }
    if (command.type === "INFO") {
      return Response.json({ ok: true, value: { manager, client, endpoint, connections: iroh.connections() } });
    }
    return Response.json({ ok: true, value: await call(command.target, command.type, command.payload) });
  } catch (error) {
    return Response.json({ ok: false, error: String(error) });
  }
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  Deno.addSignalListener(signal, () => {
    void stop().finally(() => Deno.exit(0));
  });
}
console.log(JSON.stringify({ manager, client, endpoint, port }));
await server.finished;
Deno.exit(0);
