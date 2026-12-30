/** An app outlives the restart of the mod that offers it, however long that takes, but not the mod. */
import { assertEquals, assertNotEquals } from "@std/assert";
import { listMods } from "../../classes/mods/catalog.ts";
import { type ActorId, PostalService } from "../../submodules/stageforge/mod.ts";

/** Longer than `MOD_RESTART_MS` in `petplay/sceneActors.ts`. */
const SLOW_MS = 8000;

Deno.test({
  name: "an app keeps running while its mod waits for a slow one to restart",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const dir = await Deno.makeTempDir({ prefix: "petplay-mod-restart-" });
  const file = (path: string, text: string) => Deno.writeTextFile(`${dir}/${path}`, text);
  await Promise.all(["slow", "app"].map((name) => Deno.mkdir(`${dir}/${name}`)));
  // Only the two mods of this test: none of PetPlay's or the user's.
  const disabledMods = listMods().map(({ id }) => id);
  await file("settings.json", JSON.stringify({ userMods: true, disabledMods }));
  const manifest = JSON.stringify({ name: "Test", description: "Test", main: "mod.ts" });
  await file("slow/mod.json", manifest);
  await file(
    "slow/mod.ts",
    `export default async () => {
      const ms = Number(await Deno.readTextFile(new URL("./delay", import.meta.url)));
      await new Promise((resolve) => setTimeout(resolve, ms));
    };`,
  );
  await file("slow/delay", "0");
  await file("app/mod.json", manifest);
  await file("app/mod.ts", `export default (mod) => mod.addApp({ icon: "add", tooltip: "Test" });`);
  for (const name of ["actor.tsx", "version.ts"]) {
    await Deno.copyFile(new URL(`./fixture/${name}`, import.meta.url), `${dir}/app/${name}`);
  }
  await Deno.writeFile(`${dir}/app/model.bin`, new Uint8Array(16));

  const env = { PETPLAY_SETTINGS_PATH: `${dir}/settings.json`, PETPLAY_MOD_DISCOVERY: "0" };
  const before = Object.keys(env).map((name) => [name, Deno.env.get(name)] as const);
  for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
  const postal = new PostalService();
  PostalService.performanceLoggingActive = false;
  const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload }, true) as Promise<T>;
  const add = (path: string) => postal.add(path, import.meta.url);
  try {
    const shell = await add("./shellFixture.ts");
    const sceneActors = await add("../../petplay/sceneActors.ts");
    const manager = await add("../../petplay/modManager.ts");
    await call(shell, "REGISTER", { sceneActors });
    await call(sceneActors, "SETUP", { webxr: shell, manager: null });
    await call(manager, "STARTMODS", { mainActor: shell, shell });
    await call(manager, "LOADMOD", { dir: `file://${dir}/slow` });
    await call(manager, "LOADMOD", { dir: `file://${dir}/app` });
    await call(sceneActors, "TOGGLE", { dir: `${dir}/app` });
    const running = async () =>
      (await call<{ local: { actor: string }[] }>(sceneActors, "STATUS")).local
        .map(({ actor }) => actor);
    const [actor] = await running();
    assertEquals(typeof actor, "string");

    await file("slow/delay", String(SLOW_MS));
    type Mods = Record<string, { host: string }>;
    const { app, ...others } = await call<Mods>(manager, "STATUS");
    assertEquals(Object.keys(others), ["slow"]);
    const restarted = await call<Mods>(manager, "SHELLREADY", { shell });
    assertNotEquals(restarted.app!.host, app!.host);
    assertEquals(await running(), [actor], "the same app runs after the restart");

    await call(manager, "UNLOADMOD", { id: "app" });
    await new Promise((resolve) => setTimeout(resolve, 7000));
    assertEquals(await running(), [], "it goes with its mod");
  } finally {
    await postal.shutdownAll({ bestEffort: true });
    for (const [name, value] of before) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
    await Deno.remove(dir, { recursive: true });
  }
});
