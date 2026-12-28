import { assert, assertEquals } from "@std/assert";
import { RestartNeeded } from "./restartNeeded.ts";

const id = (name: string, n: number) => `${name}@00000000-0000-4000-8000-00000000000${n}`;
const line = (who: string) => `[hot] a.ts, b.ts: ${who} has no __SNAPSHOT__; restart to apply: a.ts: x`;

Deno.test("only what needs a restart is collected, and named once", () => {
  const needed = new RestartNeeded();
  assert(!needed.add(`[hot] a.ts: patched ${id("webxr", 1)} (f)`));
  assert(!needed.add(`[hot] a.ts: reloaded ${id("webxr", 1)} (#1; a.ts: top-level code changed)`));
  assert(!needed.add("[hot] a.ts: not reloaded, `deno task check` failed (1.0s):"));
  assertEquals(needed.notice(() => true), null);
  assert(needed.add(line(id("desktopInput", 2))));
  assert(needed.add(line(id("mod_host", 3))));
  assert(needed.add(line(id("mod_host", 4))));
  assert(needed.add("[hot] a.ts: main process restart to apply: a.ts: top-level code changed"));
  const { text, stays } = needed.notice(() => true)!;
  assert(stays);
  assert(text.endsWith(": desktopInput, mod_host, main process"), text);
  needed.add(line(id("peers", 5)));
  assert(needed.notice(() => true)!.text.endsWith("main process and 1 more"));
});

Deno.test("the notice goes when what was old has been replaced", () => {
  const needed = new RestartNeeded();
  needed.add(line(id("toaster", 1)));
  assert(needed.notice((who) => who === id("toaster", 1)));
  assertEquals(needed.notice(() => false), null);
  needed.add("[hot] a.ts: main process restart to apply: a.ts: x");
  // Only a restart replaces the server.
  assert(needed.notice(() => false));
});
