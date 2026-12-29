import { assert, assertEquals, assertRejects } from "@std/assert";
import { SourcePreviews } from "./sourcePreviews.ts";

Deno.test("previews are taken one at a time, reused while fresh, and leave no files", async () => {
  let time = 0, busy = 0, most = 0, taken = 0;
  const previews = new SourcePreviews<string>(async (target, path) => {
    most = Math.max(most, ++busy);
    await new Promise((resolve) => setTimeout(resolve, 5));
    busy--;
    taken++;
    if (target === "minimized") throw new Error("no frame");
    await Deno.writeTextFile(path, target);
    return { width: 4, height: 3 };
  }, () => time);
  const [a, none] = await Promise.all([previews.get("a", "A"), previews.get("b", "minimized")]);
  assertEquals([most, none], [1, null]);
  assertEquals([a!.width, await Deno.readTextFile(a!.path)], [4, "A"]);
  assertEquals(await previews.get("a", "A"), a);
  assertEquals(taken, 2);

  time = 60_000;
  assertEquals(previews.last("a"), a);
  const newer = await previews.get("a", "A");
  assert(newer!.path !== a!.path);
  await assertRejects(() => Deno.stat(a!.path));

  await previews.keepOnly((id) => id !== "a");
  assertEquals(previews.last("a"), null);
  await assertRejects(() => Deno.stat(newer!.path));
  await previews.clear();
  await assertRejects(() => Deno.stat(newer!.path.replace(/\/[^/]+$/, "")));
});
