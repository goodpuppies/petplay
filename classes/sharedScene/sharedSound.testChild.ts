/**
 * Run by `sharedSound.test.ts`: the machine's sound from a sharer's displayShare to a viewer's
 * householdDesktops. A script stands in for `petplay-media receive-audio`; it writes how it was
 * run and what it was told to the log given as the argument.
 */
import { assertEquals } from "@std/assert";
import { PostalService, resolveActorId } from "../../submodules/stageforge/mod.ts";
import type { ActorId } from "../../submodules/stageforge/src/lib/types.ts";
import type { WorkspaceOutput } from "../environment/workspaceDisplays.ts";

async function until(ok: () => Promise<boolean>, what: string) {
  const deadline = Date.now() + 15_000;
  while (!await ok()) {
    if (Date.now() > deadline) throw new Error(what);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const log = Deno.args[0];
const postal = new PostalService();
const add = async (path: string) => resolveActorId(await postal.add(path, import.meta.url));
const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
  postal.PostMessage({ target, type, payload }, true) as Promise<T>;
const lines = () => Deno.readTextFileSync(log).trim().split("\n");
try {
  const source = await add("./sharedSound.testSource.ts");
  const share = await add("../../petplay/displayShare.ts");
  const viewer = await add("../../petplay/householdDesktops.ts");
  const counts = () => call<{ starts: number; stops: number }>(source, "__HEALTH__");
  const feed = async () =>
    (await call<WorkspaceOutput[]>(viewer, "LIST")).find((o) => o.household?.source === share);
  await call(share, "SETUP", { source, input: source });
  const screen = { name: "DP-1", input: false };
  await call(share, "SETSHARED", { screens: [screen] });
  const { token } = await call<{ token: string }>(share, "GRANTPEER", { peerKey: "bob" });
  await call(viewer, "ADDPEERSOURCE", { source: share, proof: token, label: "Alice" });

  await until(async () => await feed() !== undefined, "the shared screen is listed");
  const quiet = (await feed())!.household!;
  assertEquals([quiet.screen, quiet.peer, quiet.sound], ["DP-1", "Alice", undefined]);
  const panel = { source: share, panel: "instance:a" };
  await call(viewer, "HOLDSOUND", panel);

  await call(share, "SETSHARED", { screens: [{ ...screen, sound: true }] });
  await until(() => Promise.resolve(lines().length >= 2), "the sound plays once it is shared");
  assertEquals(lines(), ["run receive-audio sound-code", "volume 0.400"]);
  await call(viewer, "SETVOLUME", { machine: "Alice", volume: 0 });
  await until(() => Promise.resolve(lines().includes("volume 0.000")), "it can be muted");

  const { stops } = await counts();
  await call(viewer, "RELEASESOUND", panel);
  await until(
    () => Promise.resolve(lines().includes("stopped")),
    "closing the screen stops it",
  );
  await until(async () => (await counts()).stops > stops, "and the sharer stops capturing");
  assertEquals((await counts()).starts, 1);

  // Closed while the sound was still starting: it must not play on its own afterwards.
  await call(viewer, "HOLDSOUND", panel);
  await call(viewer, "RELEASESOUND", panel);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const ran = lines().filter((line) => line.startsWith("run")).length;
  const ended = lines().filter((line) => line === "stopped").length;
  assertEquals(ran, ended);
} finally {
  await postal.shutdownAll();
}
Deno.exit(0);
