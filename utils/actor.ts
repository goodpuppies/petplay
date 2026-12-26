/**
 * Runs an actor from a folder in the running PetPlay (`petplay/sceneActors.ts`), over the agent REPL.
 *
 * ```sh
 * deno task actor run actors/fumo --share   # and send it to trusted people in the instance
 * deno task actor bring fumo                # put it in front of you
 * deno task actor share fumo | unshare fumo | stop fumo | list
 * ```
 * `--port=3987` picks the PetPlay.
 */
import { resolve } from "@std/path";

const port = Deno.args.find((arg) => arg.startsWith("--port="))?.slice(7) ?? "3987";
const [command, what] = Deno.args.filter((arg) => !arg.startsWith("--"));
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
  console.error("usage: deno task actor run <folder> [--share] | bring|share|unshare|stop <id> | list");
  Deno.exit(2);
}
const response = await fetch(`http://127.0.0.1:${port}/message`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ target: "sceneActors", type: request[0], payload: request[1], reply: true }),
}).catch(() => {
  console.error(`no PetPlay with --agent-repl on port ${port}`);
  Deno.exit(1);
});
console.log(JSON.stringify(await response.json(), null, 2));
if (!response.ok) Deno.exit(1);
