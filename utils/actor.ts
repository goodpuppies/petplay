/**
 * Runs an actor from a folder in the running PetPlay (`petplay/sceneActors.ts`), over the agent REPL.
 *
 * ```sh
 * deno task actor run mods/apps/cube --share   # and send it to trusted people in the instance
 * deno task actor bring cube                # put it in front of you
 * deno task actor share cube | unshare cube | stop cube | list
 * ```
 * `--port=3987` picks the PetPlay.
 *
 * `serve <folder>` offers a folder with a `mod.json` to every PetPlay on this computer, release
 * builds too, until it is stopped (`classes/mods/modDiscovery.ts`).
 */
import { join, resolve } from "@std/path";
import { Mdns } from "../classes/oscQuery/mdns.ts";
import { PETPLAY_MOD_SERVICE_TYPE } from "../classes/mods/modDiscovery.ts";

const port = Deno.args.find((arg) => arg.startsWith("--port="))?.slice(7) ?? "3987";
const [command, what] = Deno.args.filter((arg) => !arg.startsWith("--"));
if (command === "serve" && what) await serve(await Deno.realPath(what));
const named: Record<string, () => [string, unknown]> = {
  run: () => ["RUN", { dir: resolve(what!), share: Deno.args.includes("--share") }],
  bring: () => ["BRING", { id: what }],
  share: () => ["SHARE", { id: what, share: true }],
  unshare: () => ["SHARE", { id: what, share: false }],
  stop: () => ["STOP", { id: what }],
};
const request = command === "list"
  ? ["STATUS", null] as const
  : what && command
  ? named[command]?.()
  : undefined;
if (!request) {
  console.error(
    "usage: deno task actor run <folder> [--share] | serve <folder> | bring|share|unshare|stop <id> | list",
  );
  Deno.exit(2);
}
const response = await fetch(`http://127.0.0.1:${port}/message`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    target: "sceneActors",
    type: request[0],
    payload: request[1],
    reply: true,
  }),
}).catch(() => {
  console.error(`no PetPlay with --agent-repl on port ${port}`);
  Deno.exit(1);
});
console.log(JSON.stringify(await response.json(), null, 2));
if (!response.ok) Deno.exit(1);

/** Runs until interrupted. PetPlay holds a connection open and drops the app when it closes. */
async function serve(folder: string): Promise<never> {
  await Deno.stat(join(folder, "mod.json")).catch(() => {
    console.error(`${folder} has no mod.json`);
    Deno.exit(1);
  });
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const instance = `PetPlay-App-${crypto.randomUUID().slice(0, 8)}`;
  // The folder's path is nobody else's business.
  const mdns = new Mdns(undefined, { loopbackOnly: true });
  await mdns.start();
  await mdns.publish([{
    instance,
    type: PETPLAY_MOD_SERVICE_TYPE,
    port: (listener.addr as Deno.NetAddr).port,
    host: `${instance}.local`,
    address: "127.0.0.1",
    txt: [`path=${folder}`],
  }]);
  for (const signal of ["SIGINT", ...Deno.build.os === "windows" ? [] : ["SIGTERM"]] as const) {
    Deno.addSignalListener(signal as Deno.Signal, () => void mdns.stop().then(() => Deno.exit()));
  }
  console.log(`offering ${folder}; Ctrl+C takes it away`);
  const connections: Deno.Conn[] = [];
  for await (const connection of listener) {
    connections.push(connection);
    console.log("a PetPlay connected");
  }
  Deno.exit();
}
