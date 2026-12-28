import { assertEquals } from "@std/assert";
import { type ActorId, PostalService } from "../../../submodules/stageforge/mod.ts";

async function fixture() {
  const postal = new PostalService();
  PostalService.performanceLoggingActive = false;
  const host = await postal.add("../../../tests/world-origin/host.ts", import.meta.url);
  const origin = await postal.add("./worldOrigin.ts", import.meta.url);
  const post = (target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload });
  const call = <T>(type: string, payload: unknown = null) =>
    postal.PostMessage({ target: host, type, payload }, true) as Promise<T>;
  post(origin, "ASSIGNHMD", host);
  post(origin, "ASSIGNVRC", host);
  post(origin, "ADDOVERLAY", host);
  post(origin, "STARTORIGIN");
  /** Whether webxr has a world position, once that is `expected` or time is up. */
  const known = async (expected: boolean, ms = 8000) => {
    const until = performance.now() + ms;
    while (performance.now() < until) {
      if ((await call<boolean[]>("ORIGINS")).at(-1) === expected) return expected;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return !expected;
  };
  const close = async () => {
    await postal.shutdown(origin, { bestEffort: true });
    await postal.shutdown(host, { bestEffort: true });
  };
  return { origin, post, call, known, close };
}

Deno.test("an avatar without GPS takes the world position away", async () => {
  const f = await fixture();
  try {
    await f.call("GPS", [3, 0, 4]);
    assertEquals(await f.known(true), true);
    await f.call("GPS", null);
    f.post(f.origin, "AVATARCHANGED", { avatarId: "avtr_without" });
    assertEquals(await f.known(false), false);
  } finally {
    await f.close();
  }
});

Deno.test("changing to another avatar with GPS keeps a world position throughout", async () => {
  const f = await fixture();
  try {
    await f.call("GPS", [3, 0, 4]);
    assertEquals(await f.known(true), true);
    await f.call("GPS", null);
    f.post(f.origin, "AVATARCHANGED", { avatarId: "avtr_other" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await f.call("GPS", [5, 0, 6]);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assertEquals((await f.call<boolean[]>("ORIGINS")).includes(false), false);
  } finally {
    await f.close();
  }
});
