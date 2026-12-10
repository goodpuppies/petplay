/** Playtest fixture (`tests/playtest/mods.ts`): its actor throws while loading, so it fails to start. */
import type { Mod } from "@petplay/classes/mods/mod.ts";

export default async function start(mod: Mod) {
  await mod.createActor(new URL("./badActor.ts", import.meta.url));
}
