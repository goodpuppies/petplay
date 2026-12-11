/** Playtest fixture (`tests/playtest/mods.ts`): its actor throws while loading, so it fails to start. */
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";

export default async function start() {
  await PostMan.create(new URL("./badActor.ts", import.meta.url));
}
