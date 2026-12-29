import { assertEquals } from "@std/assert";
import { GameWatch } from "./gameWatch.ts";

Deno.test("a picture does not wait for a window list that never comes", async () => {
  const game = new GameWatch();
  (game as unknown as { starting: Promise<void> }).starting = new Promise(() => {});
  assertEquals(await game.at(Date.now()), null);
});
