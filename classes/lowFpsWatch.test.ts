import { assertEquals } from "@std/assert";
import { LowFpsWatch } from "./lowFpsWatch.ts";

Deno.test("low fps: a sustained drop is reported once, then its recovery, then quiet for a while", () => {
  const watch = new LowFpsWatch();
  let now = 0;
  const run = (fps: number, seconds: number) => {
    const news: string[] = [];
    for (let i = 0; i < seconds; i++) {
      const result = watch.sample(fps, 90, now += 1000);
      if (result) news.push(result);
    }
    return news;
  };
  assertEquals(run(90, 10), []);
  assertEquals(run(40, 3), []);
  assertEquals(run(90, 1), []);
  assertEquals(run(40, 20), ["low"]);
  assertEquals(run(70, 20), []);
  assertEquals(run(90, 20), ["recovered"]);
  assertEquals(run(40, 20), []);
  assertEquals(run(40, 120), ["low"]);
});
