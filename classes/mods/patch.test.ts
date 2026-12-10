import { assertEquals, assertRejects } from "@std/assert";
import { patch } from "./patch.ts";

async function target() {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/target.ts`;
  await Deno.writeTextFile(
    path,
    `export function add(a: number, b: number) { return a + b; }
export class Counter {
  n = 0;
  bump(by: number) { this.n += by; return this.n; }
}
export function* gen() { yield 1; }
`,
  );
  const url = `file://${path}`;
  const module = await import(url) as {
    add: (a: number, b: number) => number;
    Counter: new () => { n: number; bump(by: number): number };
  };
  return { url, module };
}

Deno.test("patch: before, after and replace hooks, then removal", async () => {
  const { url, module } = await target();
  assertEquals(module.add(1, 2), 3);

  const removeBefore = await patch(url, "add", {
    before: (call) => {
      call.args[0] = 10;
    },
  });
  assertEquals(module.add(1, 2), 12, "before changes the arguments");

  const removeAfter = await patch(url, "add", {
    after: (call) => {
      call.result = (call.result as number) * 2;
    },
  });
  assertEquals(module.add(1, 2), 24, "after changes the result");

  const removeReplace = await patch(url, "add", {
    replace: (call, original) => (original(...call.args) as number) + 1000,
  });
  assertEquals(module.add(1, 2), 2024, "replace wraps the original");

  removeBefore();
  removeAfter();
  removeReplace();
  assertEquals(module.add(1, 2), 3, "without hooks the wrapper passes through");
});

Deno.test("patch: a class method keeps its this", async () => {
  const { url, module } = await target();
  const remove = await patch(url, "Counter.bump", {
    before: (call) => {
      call.args[0] = (call.args[0] as number) * 10;
    },
  });
  const counter = new module.Counter();
  assertEquals(counter.bump(1), 10);
  assertEquals(counter.n, 10);
  remove();
  assertEquals(counter.bump(1), 11);
});

Deno.test("patch: missing targets and generators are refused", async () => {
  const { url } = await target();
  await assertRejects(() => patch(url, "nope", {}), Error, "no top-level nope");
  await assertRejects(() => patch(url, "gen", {}), Error, "generator");
  await assertRejects(() => patch(`${url}?not-loaded`, "add", {}), Error, "not loaded");
});

Deno.test("patch: a function whose module has a let written elsewhere", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/store.ts`;
  await Deno.writeTextFile(
    path,
    `let forward: ((v: string) => void) | null = null;
let made = 0;
export function setForward(f: (v: string) => void) { forward = f; }
export function push(title: string, id = ++made) {
  forward?.(title);
  if (title === "early") return;
  return \`\${id}:\${title}\`;
}
export function count() { return made; }
`,
  );
  const url = `file://${path}`;
  const store = await import(url) as {
    setForward(f: (v: string) => void): void;
    push(title: string, id?: number): string | undefined;
    count(): number;
  };
  const seen: string[] = [];
  store.setForward((v) => seen.push(v));
  const remove = await patch(url, "push", {
    before: (call) => {
      call.args[0] = `[mod] ${call.args[0]}`;
    },
    after: (call) => {
      call.result = call.result ?? "none";
    },
  });
  assertEquals(store.push("a"), "1:[mod] a");
  assertEquals(store.count(), 1, "a default parameter is evaluated once");
  assertEquals(store.push("early"), "2:[mod] early", "the hook changed the title");
  assertEquals(seen, ["[mod] a", "[mod] early"]);
  remove();
  assertEquals(store.push("early"), undefined, "a bare return passes through");
  const skip = await patch(url, "push", {
    before: (call) => {
      call.skip = true;
      call.result = "skipped";
    },
  });
  assertEquals(store.push("b"), "skipped");
  skip();
});
